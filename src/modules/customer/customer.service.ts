import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { cacheGet, cacheSet, cacheDel, cacheDelPattern } from '../../lib/redis.js';
import { NotFoundError, ValidationError, ForbiddenError } from '../../utils/errors.js';
import { env } from '../../config/env.js';
import { randomBytes } from 'crypto';
import { notifyNewOrderPlaced, sendNotification } from '../notification/notification.service.js';
import { getPublicPaymentConfig } from '../admin/settings/settings.service.js';
import { createAuditLog } from '../audit/audit.service.js';

const memCartCoupons = new Map<string, string>();

async function resolveDistrictId(districtId?: string) {
  if (districtId && districtId !== 'default') return districtId;
  const d = await prisma.district.findFirst({ where: { isActive: true }, orderBy: { createdAt: 'asc' } });
  if (!d) throw new NotFoundError('No district configured — ask admin to create one');
  return d.id;
}

async function getAppSettings() {
  const rows = await prisma.appSetting.findMany();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

async function validateCoupon(code: string, customerId: string, subtotal: number, vendorIds?: string[], categoryIds?: string[]) {
  const coupon = await prisma.coupon.findFirst({
    where: { code: code.toUpperCase(), isActive: true },
  });
  if (!coupon) throw new ValidationError('Invalid coupon code');
  const now = new Date();
  if (coupon.startsAt && coupon.startsAt > now) throw new ValidationError('Coupon not active yet');
  if (coupon.endsAt && coupon.endsAt < now) throw new ValidationError('Coupon expired');
  if (coupon.minOrder && subtotal < Number(coupon.minOrder)) {
    throw new ValidationError(`Minimum order ₹${coupon.minOrder} required for this coupon`);
  }
  if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) {
    throw new ValidationError('Coupon usage limit reached');
  }

  const scope = (coupon as any).scope as string | null | undefined;
  if (scope === 'VENDOR' && (coupon as any).vendorId) {
    if (vendorIds && !vendorIds.includes((coupon as any).vendorId)) {
      throw new ValidationError('This coupon is not valid for items in your cart');
    }
  }
  if (scope === 'CATEGORY' && (coupon as any).categoryId) {
    if (categoryIds && !categoryIds.includes((coupon as any).categoryId)) {
      throw new ValidationError('This coupon is not valid for the categories in your cart');
    }
  }

  const userUses = await prisma.customerCoupon.count({ where: { customerId, couponId: coupon.id } });
  if (userUses >= coupon.perUserLimit) throw new ValidationError('You have already used this coupon');

  let discount = 0;
  if (coupon.discountAmt) discount = Number(coupon.discountAmt);
  else if (coupon.discountPct) {
    discount = (subtotal * Number(coupon.discountPct)) / 100;
    if (coupon.maxDiscount) discount = Math.min(discount, Number(coupon.maxDiscount));
  }
  return { coupon, discount: Math.min(discount, subtotal) };
}

async function getDeliveryCharge(districtId: string, subtotal: number) {
  const rule = await prisma.deliveryChargeRule.findFirst({
    where: { districtId, isActive: true },
    orderBy: { minDistance: 'asc' },
  });
  if (!rule) return 0;
  if (rule.freeAbove && subtotal >= Number(rule.freeAbove)) return 0;
  return Number(rule.charge);
}

async function getCartCouponCode(customerId: string) {
  const cached = await cacheGet<string>(`cart:coupon:${customerId}`);
  return cached ?? memCartCoupons.get(customerId) ?? null;
}

async function setCartCouponCode(customerId: string, code: string | null) {
  if (code) {
    memCartCoupons.set(customerId, code);
    await cacheSet(`cart:coupon:${customerId}`, code, 3600);
  } else {
    memCartCoupons.delete(customerId);
    await cacheDel(`cart:coupon:${customerId}`);
  }
}

// ─── Home Feed ─────────────────────────────────────────────────────────────────
function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371; // km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

function hasCoords(lat?: number, lng?: number): lat is number {
  return Number.isFinite(lat) && Number.isFinite(lng);
}

function vendorLatLng(v: {
  latitude?: number | null;
  longitude?: number | null;
  area?: { latitude?: number | null; longitude?: number | null } | null;
}) {
  const lat = v.latitude ?? v.area?.latitude ?? null;
  const lng = v.longitude ?? v.area?.longitude ?? null;
  return lat != null && lng != null ? { lat, lng } : null;
}

/** Distance + in-radius flag for a vendor relative to customer coords. */
function vendorDistanceInfo(
  lat: number,
  lng: number,
  v: { deliveryRadius: number } & Parameters<typeof vendorLatLng>[0],
): { distance?: number; inDeliveryRadius: boolean } {
  const point = vendorLatLng(v);
  if (!point) return { inDeliveryRadius: false };
  const distance = calculateDistance(lat, lng, point.lat, point.lng);
  return { distance, inDeliveryRadius: distance <= v.deliveryRadius };
}

async function buildVendorDistanceMaps(lat: number, lng: number, districtId?: string) {
  const vendors = await prisma.vendor.findMany({
    where: { status: 'APPROVED', ...(districtId ? { districtId } : {}) },
    select: {
      id: true,
      latitude: true,
      longitude: true,
      deliveryRadius: true,
      area: { select: { latitude: true, longitude: true } },
    },
  });
  const distanceMap: Record<string, number> = {};
  const radiusMap: Record<string, boolean> = {};
  for (const v of vendors) {
    const info = vendorDistanceInfo(lat, lng, v);
    if (info.distance != null) distanceMap[v.id] = info.distance;
    radiusMap[v.id] = info.inDeliveryRadius;
  }
  return { distanceMap, radiusMap };
}

export async function getHomeFeed(districtIdInput: string, areaId?: string, lat?: number, lng?: number) {
  if (hasCoords(lat, lng) && (!districtIdInput || districtIdInput === 'default')) {
    return getHomeFeedByLocation(lat, lng!);
  }
  const districtId = await resolveDistrictId(districtIdInput);
  const cacheKey = `home:feed:${districtId}:${areaId ?? 'all'}`;
  
  const cached = await cacheGet<unknown>(cacheKey);
  if (cached) return cached;
  
  const [banners, categories] = await Promise.all([
    prisma.banner.findMany({ where: { OR: [{ districtId }, { districtId: null }], isActive: true }, orderBy: { sortOrder: 'asc' }, take: 10 }),
    prisma.category.findMany({ where: { parentId: null, isActive: true }, orderBy: { sortOrder: 'asc' }, take: 12 }),
  ]);

  const feed = { banners, categories };
  await cacheSet(cacheKey, feed, 120);
  return feed;
}

/** GPS-first home feed — no districtId needed. Only returns banners and categories. */
export async function getHomeFeedByLocation(lat: number, lng: number) {
  const cacheKey = `home:feed:gps:${lat.toFixed(4)}:${lng.toFixed(4)}`;
  const cached = await cacheGet<unknown>(cacheKey);
  if (cached) return cached;

  const [banners, categories] = await Promise.all([
    prisma.banner.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' }, take: 10 }),
    prisma.category.findMany({ where: { parentId: null, isActive: true }, orderBy: { sortOrder: 'asc' }, take: 12 }),
  ]);

  const feed = { serviced: true, banners, categories };
  await cacheSet(cacheKey, feed, 120);
  return feed;
}

/** Reverse geocode lat/lng to real town, area & district names */
export async function reverseGeocodeLocation(lat: number, lng: number) {
  const cacheKey = `geo:rev:${lat.toFixed(4)}:${lng.toFixed(4)}`;
  const cached = await cacheGet<{ displayName: string; locality: string; district: string }>(cacheKey);
  if (cached) return cached;

  let local = '';
  let district = '';

  // Strategy 1: Google Maps API (Highest Accuracy if Key available)
  if (env.GOOGLE_MAP_API_KEY) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${env.GOOGLE_MAP_API_KEY}`, { signal: controller.signal });
      clearTimeout(timeout);
      
      if (res.ok) {
        const data: any = await res.json();
        if (data.status === 'OK' && data.results && data.results.length > 0) {
           const result = data.results.find((r: any) => !r.types.includes('plus_code')) || data.results[0];
           
           const getC = (t: string) => result.address_components.find((c: any) => c.types.includes(t))?.short_name;
           const sub2 = getC('sublocality_level_2') || getC('neighborhood');
           const sub1 = getC('sublocality_level_1');
           const loc = getC('locality');
           const route = getC('route');
           
           local = [sub2, sub1, loc].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || route || result.formatted_address.split(',')[0];
           district = getC('administrative_area_level_3') || getC('administrative_area_level_2') || '';
        }
      }
    } catch (e) {
       console.warn('[Server Geocode] Google Maps failed, falling back...', e);
    }
  }

  // Strategy 2: OpenStreetMap Nominatim (High Accuracy Fallback)
  if (!local || !district) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
        {
          headers: { 'User-Agent': 'DistrictMart-Server/1.0 (contact@districtmart.com)' },
          signal: controller.signal,
        }
      );
      clearTimeout(timeout);
      if (res.ok) {
        const data: any = await res.json();
        const addr = data.address || {};
        const suburb = addr.suburb || addr.neighbourhood || addr.village || addr.city_district || addr.road || '';
        const town = addr.town || addr.city || '';
        
        if (suburb && town && suburb !== town) {
          local = `${suburb}, ${town}`;
        } else {
          local = suburb || town || '';
        }
        district = (addr.state_district || addr.county || addr.city || '').replace(/ district/i, '').replace(/ taluk/i, '').trim();
      }
    } catch (e) {
      console.warn('[Server Geocode] Nominatim failed, falling back to BigDataCloud...', e);
    }
  }

  // Strategy 2: BigDataCloud API (Town/City level Fallback)
  if (!local || !district) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(
        `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=en`,
        { signal: controller.signal }
      );
      clearTimeout(timeout);
      if (res.ok) {
        const data: any = await res.json();
        const adminList = Array.isArray(data.localityInfo?.administrative)
          ? [...data.localityInfo.administrative].sort((a, b) => (b.order || 0) - (a.order || 0))
          : [];

        if (!local) {
          for (const a of adminList) {
            if (a.adminLevel >= 6 && a.name && !a.name.toLowerCase().includes('taluk') && !a.name.toLowerCase().includes('district')) {
              local = a.name.trim();
              break;
            }
          }
          if (!local) local = data.locality || data.city || '';
        }

        if (!district) {
          const distObj = adminList.find(
            (a: any) => a.adminLevel === 5 || a.name?.toLowerCase().includes('district')
          );
          if (distObj) {
            district = distObj.name.replace(/ district/i, '').replace(/ taluk/i, '').trim();
          }
          if (!district) district = (data.principalSubdivision || '').trim();
        }
      }
    } catch (e) {
      console.warn('[Server Geocode] BigDataCloud failed...', e);
    }
  }

  // Strategy 3: Database nearest district/area coordinate match fallback
  if (!local || !district) {
    const districts = await prisma.district.findMany({ where: { isActive: true, latitude: { not: null } } });
    if (districts.length > 0) {
      const nearestDist = districts.reduce((best, d) => {
        const d1 = calculateDistance(lat, lng, d.latitude!, d.longitude!);
        const d2 = calculateDistance(lat, lng, best.latitude!, best.longitude!);
        return d1 < d2 ? d : best;
      });
      district = nearestDist.name;

      const areas = await prisma.area.findMany({ where: { districtId: nearestDist.id, isActive: true, latitude: { not: null } } });
      if (areas.length > 0) {
        const nearestArea = areas.reduce((best, a) => {
          const d1 = calculateDistance(lat, lng, a.latitude!, a.longitude!);
          const d2 = calculateDistance(lat, lng, best.latitude!, best.longitude!);
          return d1 < d2 ? a : best;
        });
        local = nearestArea.name;
      }
    }
  }

  const displayName = local && district && local.toLowerCase() !== district.toLowerCase()
    ? `${local}, ${district}`
    : (local || district || 'Your Location');

  const result = { displayName, locality: local, district };
  await cacheSet(cacheKey, result, 86400); // 24hr cache
  return result;
}

/** Save or update device location in DeviceLocation and Customer tables */
export async function saveDeviceLocation(data: {
  deviceId: string;
  displayName: string;
  latitude: number;
  longitude: number;
  districtId?: string;
  areaId?: string;
  customerId?: string;
}) {
  const result = await prisma.deviceLocation.upsert({
    where: { deviceId: data.deviceId },
    update: {
      displayName: data.displayName,
      latitude: data.latitude,
      longitude: data.longitude,
      districtId: data.districtId,
      areaId: data.areaId,
      customerId: data.customerId,
      updatedAt: new Date(),
    },
    create: {
      deviceId: data.deviceId,
      displayName: data.displayName,
      latitude: data.latitude,
      longitude: data.longitude,
      districtId: data.districtId,
      areaId: data.areaId,
      customerId: data.customerId,
    },
  });

  if (data.customerId) {
    await prisma.customer.update({
      where: { id: data.customerId },
      data: {
        currentLatitude: data.latitude,
        currentLongitude: data.longitude,
        currentLocation: data.displayName,
      },
    }).catch((err) => {
      console.warn('[saveDeviceLocation] Customer update error:', err);
    });
  }

  return result;
}


export async function listPublicDistricts() {

  return prisma.district.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } });
}


export async function listPublicAreas(districtId: string) {
  return prisma.area.findMany({ where: { districtId, isActive: true }, orderBy: { name: 'asc' } });
}

export async function listCategories() {
  return prisma.category.findMany({
    where: { parentId: null, isActive: true },
    select: {
      id: true,
      name: true,
      imageUrl: true,
      children: { 
        where: { isActive: true }, 
        orderBy: { sortOrder: 'asc' },
        select: { id: true, name: true, imageUrl: true, parentId: true }
      }
    },
    orderBy: { sortOrder: 'asc' },
  });
}

export async function listShops(districtIdInput?: string, areaId?: string, categoryId?: string, lat?: number, lng?: number) {
  const gps = hasCoords(lat, lng);
  const districtId = districtIdInput && districtIdInput !== 'default'
    ? districtIdInput
    : gps
      ? undefined
      : await resolveDistrictId(districtIdInput);

  let categoryCondition: any = {};
  if (categoryId) {
    const category = await prisma.category.findFirst({
      where: {
        OR: [
          { id: categoryId },
          { slug: categoryId },
        ],
      },
      include: {
        children: { select: { id: true, name: true, slug: true } },
        parent: { select: { id: true, name: true, slug: true } },
      },
    });

    if (category) {
      const children = category.children || [];
      const allCatIds = [category.id, ...children.map((c) => c.id)];
      const allCatNames = [category.name, ...children.map((c) => c.name)].filter(Boolean);
      const allCatSlugs = [category.slug, ...children.map((c) => c.slug)].filter(Boolean);

      // Build dynamic shopCategory filters directly from the database category and its subcategories
      const shopCategoryFilters: any[] = [
        { shopCategory: { in: allCatNames } },
        { shopCategory: { in: allCatSlugs } },
        { shopCategory: category.id },
      ];

      // Dynamically extract words/tokens from database category names (length >= 3)
      // so any partial match or variations work without hardcoding any specific category name
      const dynamicTokens = new Set<string>();
      allCatNames.forEach((catName) => {
        const tokens = catName.split(/[\s&,/\\-]+/).map((t) => t.trim()).filter((t) => t.length >= 3);
        tokens.forEach((t) => dynamicTokens.add(t));
      });

      for (const token of dynamicTokens) {
        shopCategoryFilters.push({ shopCategory: { contains: token } });
        shopCategoryFilters.push({ shopName: { contains: token } });
        shopCategoryFilters.push({ description: { contains: token } });
      }

      // Also match vendors who registered under this category in VendorRequest (via customerId) even if they haven't uploaded products yet
      const matchingRequests = await prisma.vendorRequest.findMany({
        where: {
          OR: [
            { shopCategory: { in: allCatNames } },
            { shopCategory: { in: allCatSlugs } },
            ...Array.from(dynamicTokens).map((token) => ({ shopCategory: { contains: token } })),
            ...Array.from(dynamicTokens).map((token) => ({ description: { contains: token } })),
          ],
        },
        select: { customerId: true },
      });
      const matchingCustomerIds = matchingRequests.map((r) => r.customerId).filter(Boolean);
      if (matchingCustomerIds.length > 0) {
        shopCategoryFilters.push({ customerId: { in: matchingCustomerIds } });
      }

      categoryCondition = {
        OR: [
          // 1. Vendor has published or approved products in this category or child subcategories
          {
            products: {
              some: {
                OR: [
                  { categoryId: { in: allCatIds } },
                  { subCategoryId: { in: allCatIds } },
                ],
                status: { in: ['PUBLISHED', 'APPROVED'] },
                isActive: true,
              },
            },
          },
          // 2. Vendor belongs to category via shopCategory, shopName, description, or registration data
          ...shopCategoryFilters,
        ],
      };
    } else {
      categoryCondition = {
        OR: [
          {
            products: {
              some: {
                OR: [
                  { categoryId },
                  { subCategoryId: categoryId },
                ],
                status: { in: ['PUBLISHED', 'APPROVED'] },
                isActive: true,
              },
            },
          },
          { shopCategory: categoryId },
        ],
      };
    }
  }

  let allVendors: any[] = await prisma.vendor.findMany({
    where: {
      status: 'APPROVED',
      ...(districtId ? { districtId } : {}),
      ...(categoryCondition.OR ? { OR: categoryCondition.OR } : {}),
    } as any,
    select: {
      id: true,
      shopName: true,
      logoUrl: true,
      bannerUrl: true,
      rating: true,
      minOrderValue: true,
      address: true,
      shopCategory: true,
      areaId: true,
      area: { select: { name: true, latitude: true, longitude: true } },
      latitude: true,
      longitude: true,
      deliveryRadius: true,
      isVerified: true,
      premiumExpiresAt: true,
      _count: { select: { products: { where: { status: { in: ['PUBLISHED', 'APPROVED'] }, isActive: true } } } },
    } as any,
    orderBy: { rating: 'desc' },
  }) as any[];

  // Fallback 1: If district filter produced 0 vendors, search vendors matching the category across any district
  if (allVendors.length === 0 && districtId && categoryCondition.OR) {
    allVendors = await prisma.vendor.findMany({
      where: {
        status: 'APPROVED',
        OR: categoryCondition.OR,
      } as any,
      select: {
        id: true,
        shopName: true,
        logoUrl: true,
        bannerUrl: true,
        rating: true,
        minOrderValue: true,
        address: true,
        shopCategory: true,
        areaId: true,
        area: { select: { name: true, latitude: true, longitude: true } },
        latitude: true,
        longitude: true,
        deliveryRadius: true,
        isVerified: true,
        premiumExpiresAt: true,
        _count: { select: { products: { where: { status: { in: ['PUBLISHED', 'APPROVED'] }, isActive: true } } } },
      } as any,
      orderBy: { rating: 'desc' },
    }) as any[];
  }

  // Fallback 2: ONLY when NO category filter is applied and district produced 0 vendors, show all approved vendors
  if (allVendors.length === 0 && !categoryId) {
    allVendors = await prisma.vendor.findMany({
      where: {
        status: 'APPROVED',
      } as any,
      select: {
        id: true,
        shopName: true,
        logoUrl: true,
        bannerUrl: true,
        rating: true,
        minOrderValue: true,
        address: true,
        shopCategory: true,
        areaId: true,
        area: { select: { name: true, latitude: true, longitude: true } },
        latitude: true,
        longitude: true,
        deliveryRadius: true,
        isVerified: true,
        premiumExpiresAt: true,
        _count: { select: { products: { where: { status: { in: ['PUBLISHED', 'APPROVED'] }, isActive: true } } } },
      } as any,
      orderBy: { rating: 'desc' },
    }) as any[];
  }

  let processedVendors = allVendors.map((v: any) => {
    let distance: number | undefined;
    let inDeliveryRadius = true;
    const point = vendorLatLng(v);
    if (gps && point) {
      distance = calculateDistance(lat!, lng!, point.lat, point.lng);
      inDeliveryRadius = distance <= Number(v.deliveryRadius ?? 5);
    }
    const isVerified = Boolean(v.isVerified && (!v.premiumExpiresAt || new Date(v.premiumExpiresAt) > new Date()));
    return { ...v, isVerified, distance, inDeliveryRadius };
  });

  if (gps) {
    processedVendors.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
  }

  return processedVendors;
}

export async function getShop(vendorId: string, lat?: number, lng?: number) {
  const vendor = await prisma.vendor.findFirst({
    where: { id: vendorId, status: 'APPROVED' },
    select: {
      id: true,
      shopName: true,
      phone: true,
      logoUrl: true,
      bannerUrl: true,
      rating: true,
      ratingCount: true,
      minOrderValue: true,
      address: true,
      fssaiNumber: true,
      isOpen: true,
      districtId: true,
      deliveryRadius: true,
      latitude: true,
      longitude: true,
      isVerified: true,
      premiumExpiresAt: true,
      area: { select: { name: true, latitude: true, longitude: true, district: { select: { name: true } } } },
      reviews: { select: { id: true, rating: true, comment: true, createdAt: true, customer: { select: { name: true } } } },
    },
  });
  if (!vendor) throw new NotFoundError('Shop not found');

  let distance: number | undefined;
  let inDeliveryRadius = true;
  if (hasCoords(lat, lng)) {
    const point = vendorLatLng(vendor);
    if (point) {
      distance = calculateDistance(lat!, lng!, point.lat, point.lng);
      inDeliveryRadius = distance <= vendor.deliveryRadius;
    } else {
      inDeliveryRadius = false;
    }
  }

  const isVerified = Boolean(vendor.isVerified && (!vendor.premiumExpiresAt || new Date(vendor.premiumExpiresAt) > new Date()));
  return { ...vendor, isVerified, distance, inDeliveryRadius };
}

export async function getShopProducts(vendorId: string, categoryId?: string) {
  let categoryFilter: any = {};
  if (categoryId) {
    const category = await prisma.category.findFirst({
      where: { OR: [{ id: categoryId }, { slug: categoryId }] },
      include: { children: { select: { id: true } } },
    });
    if (category) {
      const allCatIds = [category.id, ...(category.children || []).map((c) => c.id)];
      categoryFilter = {
        OR: [
          { categoryId: { in: allCatIds } },
          { subCategoryId: { in: allCatIds } },
        ],
      };
    } else {
      categoryFilter = {
        OR: [
          { categoryId },
          { subCategoryId: categoryId },
        ],
      };
    }
  }

  return prisma.product.findMany({
    where: {
      vendorId,
      status: { in: ['PUBLISHED', 'APPROVED'] },
      isActive: true,
      ...categoryFilter,
    },
    select: {
      id: true,
      name: true,
      mrp: true,
      sellingPrice: true,
      wholesalePrice: true,
      unit: true,
      weight: true,
      minOrderQty: true,
      orderMode: true,
      images: { take: 1, select: { url: true } },
      inventory: { select: { stock: true } },
      category: { select: { name: true } },
    },
    orderBy: { name: 'asc' },
  });
}

export async function getProduct(productId: string, user?: { role: string; sub: string }) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: {
      id: true,
      name: true,
      description: true,
      brand: true,
      sellingPrice: true,
      wholesalePrice: true,
      mrp: true,
      unit: true,
      weight: true,
      minOrderQty: true,
      orderMode: true,
      tags: true,
      status: true,
      vendorId: true,
      categoryId: true,
      images: { select: { url: true, isPrimary: true } },
      inventory: { select: { stock: true } },
      category: { select: { name: true } },
      subCategory: { select: { name: true } },
      vendor: { select: { id: true, shopName: true, slug: true, phone: true, isVerified: true, premiumExpiresAt: true } },
      reviews: { where: { isVisible: true }, take: 10, select: { rating: true, comment: true, createdAt: true, customer: { select: { name: true } } } }
    }
  });
  if (!product) throw new NotFoundError('Product not found');

  if (product.status !== 'PUBLISHED') {
    if (user?.role !== 'VENDOR' || user.sub !== product.vendorId) {
      throw new NotFoundError('Product not found');
    }
  }

  const relatedProducts = await prisma.product.findMany({
    where: { 
      categoryId: product.categoryId, 
      id: { not: productId },
      status: 'PUBLISHED'
    },
    take: 6,
    select: {
      id: true,
      name: true,
      mrp: true,
      sellingPrice: true,
      wholesalePrice: true,
      unit: true,
      weight: true,
      minOrderQty: true,
      orderMode: true,
      images: { take: 1, select: { url: true } },
      vendor: { select: { shopName: true, isVerified: true, premiumExpiresAt: true } }
    }
  });

  const isVerified = Boolean((product.vendor as any)?.isVerified && (!(product.vendor as any)?.premiumExpiresAt || new Date((product.vendor as any).premiumExpiresAt) > new Date()));
  const mappedRelated = relatedProducts.map((rp: any) => ({
    ...rp,
    vendor: rp.vendor
      ? {
          ...rp.vendor,
          isVerified: Boolean(
            rp.vendor.isVerified &&
              (!rp.vendor.premiumExpiresAt || new Date(rp.vendor.premiumExpiresAt) > new Date())
          ),
        }
      : rp.vendor,
  }));
  return { ...product, vendor: { ...product.vendor, isVerified }, relatedProducts: mappedRelated };
}

// ─── Product List ───────────────────────────────────────────────────────────────
export async function listProducts(categoryId?: string, districtIdInput?: string, sort?: string, page = 1, limit = 20, lat?: number, lng?: number) {
  const districtId = districtIdInput ? await resolveDistrictId(districtIdInput) : undefined;
  const skip = (page - 1) * limit;
  const orderBy: any =
    sort === 'price_asc' ? { sellingPrice: 'asc' } :
    sort === 'price_desc' ? { sellingPrice: 'desc' } :
    sort === 'name' ? { name: 'asc' } :
    { createdAt: 'desc' };

  let vendorDistanceMap: Record<string, number> = {};
  let vendorRadiusMap: Record<string, boolean> = {};
  if (hasCoords(lat, lng)) {
    const maps = await buildVendorDistanceMaps(lat!, lng!, districtId);
    vendorDistanceMap = maps.distanceMap;
    vendorRadiusMap = maps.radiusMap;
  }

  let categoryFilter: any = {};
  if (categoryId) {
    const category = await prisma.category.findFirst({
      where: { OR: [{ id: categoryId }, { slug: categoryId }] },
      include: { children: { select: { id: true } } },
    });
    if (category) {
      const allCatIds = [category.id, ...(category.children || []).map((c) => c.id)];
      categoryFilter = {
        OR: [
          { categoryId: { in: allCatIds } },
          { subCategoryId: { in: allCatIds } },
        ],
      };
    } else {
      categoryFilter = {
        OR: [
          { categoryId },
          { subCategoryId: categoryId },
        ],
      };
    }
  }

  const where: any = {
    status: { in: ['PUBLISHED', 'APPROVED'] },
    isActive: true,
    ...(districtId
      ? { vendor: { districtId, status: 'APPROVED' } }
      : hasCoords(lat, lng)
        ? { vendor: { status: 'APPROVED' } }
        : {}),
    ...categoryFilter,
  };

  const [rawProducts, total] = await Promise.all([
    prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        mrp: true,
        sellingPrice: true,
        wholesalePrice: true,
        unit: true,
        weight: true,
        minOrderQty: true,
        orderMode: true,
        categoryId: true,
        vendorId: true,
        images: { where: { isPrimary: true }, take: 1, select: { url: true } },
        vendor: { select: { shopName: true, id: true, isVerified: true, premiumExpiresAt: true } },
        category: { select: { name: true } },
      },
      orderBy,
      skip,
      take: limit,
    }),
    prisma.product.count({ where }),
  ]);

  const products = rawProducts.map((p) => {
    const isVerified = Boolean((p.vendor as any)?.isVerified && (!(p.vendor as any)?.premiumExpiresAt || new Date((p.vendor as any).premiumExpiresAt) > new Date()));
    return {
      ...p,
      vendor: {
        ...p.vendor,
        isVerified,
        distance: vendorDistanceMap[p.vendorId],
        inDeliveryRadius: vendorRadiusMap[p.vendorId] ?? true,
      },
    };
  });

  if (hasCoords(lat, lng)) {
    products.sort((a, b) => (a.vendor.distance ?? Infinity) - (b.vendor.distance ?? Infinity));
  }

  return { products, total, page, limit, totalPages: Math.ceil(total / limit) };
}

// ─── Search ────────────────────────────────────────────────────────────────────
export async function search(q: string, districtIdInput?: string, scope?: string, customerId?: string, lat?: number, lng?: number) {
  const query = q.trim();
  if (!query) return { products: [], shops: [], categories: [] };
  const districtId = districtIdInput ? await resolveDistrictId(districtIdInput) : undefined;
  await prisma.searchLog.create({ data: { query, districtId, customerId } });

  const isPg = process.env.DATABASE_URL?.startsWith('postgres');
  const modeObj = isPg ? { mode: 'insensitive' } : {};

  let vendorDistanceMap: Record<string, number> = {};
  let vendorRadiusMap: Record<string, boolean> = {};
  if (hasCoords(lat, lng)) {
    const maps = await buildVendorDistanceMaps(lat!, lng!, districtId);
    vendorDistanceMap = maps.distanceMap;
    vendorRadiusMap = maps.radiusMap;
  }

  const productWhere = {
    status: 'PUBLISHED' as const,
    OR: [
      { name: { contains: query, ...modeObj } },
      { brand: { contains: query, ...modeObj } },
    ],
    ...(districtId
      ? { vendor: { districtId } }
      : hasCoords(lat, lng)
        ? { vendor: { status: 'APPROVED' } }
        : {}),
  } as any;
  
  const shopWhere = {
    shopName: { contains: query, ...modeObj },
    status: 'APPROVED',
    ...(districtId ? { districtId } : {}),
  } as any;

  const [productsRaw, shops, categories] = await Promise.all([
    scope === 'shops' ? [] : prisma.product.findMany({ 
      where: productWhere, 
      take: 20, 
      select: {
        id: true,
        name: true,
        mrp: true,
        sellingPrice: true,
        wholesalePrice: true,
        unit: true,
        minOrderQty: true,
        orderMode: true,
        vendorId: true,
        images: { take: 1, select: { url: true } },
        vendor: { select: { shopName: true, id: true, isVerified: true, premiumExpiresAt: true } }
      }
    }),
    scope === 'products' ? [] : prisma.vendor.findMany({ 
      where: shopWhere, 
      take: 20,
      select: {
        id: true,
        shopName: true,
        logoUrl: true,
        rating: true,
        latitude: true,
        longitude: true,
        deliveryRadius: true,
        isVerified: true,
        premiumExpiresAt: true,
        area: { select: { name: true, latitude: true, longitude: true } }
      }
    }),
    scope === 'products' || scope === 'shops' ? [] : prisma.category.findMany({ 
      where: { name: { contains: query, ...modeObj } } as any, 
      take: 5,
      select: { id: true, name: true, imageUrl: true }
    }),
  ]);

  const processedShops = (shops as any[]).map(v => {
    let distance: number | undefined;
    let inDeliveryRadius = true;
    const point = vendorLatLng(v);
    if (hasCoords(lat, lng) && point) {
      distance = calculateDistance(lat!, lng!, point.lat, point.lng);
      inDeliveryRadius = distance <= v.deliveryRadius;
    } else if (hasCoords(lat, lng)) {
      inDeliveryRadius = false;
    }
    const isVerified = Boolean(v.isVerified && (!v.premiumExpiresAt || new Date(v.premiumExpiresAt) > new Date()));
    return { 
      id: v.id, shopName: v.shopName, logoUrl: v.logoUrl, rating: v.rating, area: v.area,
      isVerified,
      distance, 
      inDeliveryRadius 
    };
  });

  if (hasCoords(lat, lng)) {
    processedShops.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
  }

  const products = (productsRaw as any[]).map((p) => {
    const isVerified = Boolean(p.vendor?.isVerified && (!p.vendor.premiumExpiresAt || new Date(p.vendor.premiumExpiresAt) > new Date()));
    return {
      ...p,
      vendor: {
        ...p.vendor,
        isVerified,
        distance: vendorDistanceMap[p.vendorId],
        inDeliveryRadius: vendorRadiusMap[p.vendorId] ?? true,
      },
    };
  });

  if (hasCoords(lat, lng)) {
    products.sort((a, b) => (a.vendor?.distance ?? Infinity) - (b.vendor?.distance ?? Infinity));
  }

  return { products, shops: processedShops, categories };
}

export async function getTrendingSearches(districtIdInput?: string) {
  const districtId = districtIdInput ? await resolveDistrictId(districtIdInput) : undefined;
  const since = new Date(Date.now() - 7 * 86400000);
  const logs = await prisma.searchLog.groupBy({
    by: ['query'],
    where: { createdAt: { gte: since }, ...(districtId ? { districtId } : {}) },
    _count: true,
    orderBy: { _count: { query: 'desc' } },
    take: 10,
  });
  return logs.map((l) => ({ query: l.query, count: l._count }));
}

export async function getRecentSearches(customerId: string) {
  const logs = await prisma.searchLog.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    take: 20,
    distinct: ['query'],
  });
  return logs.map((l) => l.query);
}

export async function addRecentSearch(customerId: string, query: string) {
  const q = query.trim();
  if (!q) return [];
  await prisma.searchLog.create({ data: { customerId, query: q } });
  return getRecentSearches(customerId);
}

export async function clearRecentSearches(customerId: string) {
  await prisma.searchLog.deleteMany({ where: { customerId } });
}
// ─── Cart ──────────────────────────────────────────────────────────────────────
export async function getCart(customerId: string) {
  const items = await prisma.cartItem.findMany({
    where: { customerId },
    select: {
      id: true,
      productId: true,
      quantity: true,
      vendorId: true,
      vendor: { select: { id: true, shopName: true, minOrderValue: true, districtId: true, latitude: true, longitude: true, isVerified: true, premiumExpiresAt: true } },
      product: {
        select: {
          id: true,
          name: true,
          sellingPrice: true,
          wholesalePrice: true,
          mrp: true,
          unit: true,
          weight: true,
          minOrderQty: true,
          images: { take: 1, select: { url: true } },
          inventory: { select: { stock: true } }
        }
      }
    }
  });
  const subtotal = items.reduce((s, i) => s + Number(i.product.sellingPrice) * i.quantity, 0);
  const couponCode = await getCartCouponCode(customerId);
  let couponPreview: { code: string; discount: number } | null = null;
  if (couponCode && subtotal > 0) {
    try {
      const { coupon, discount } = await validateCoupon(couponCode, customerId, subtotal);
      couponPreview = { code: coupon.code, discount };
    } catch {
      await setCartCouponCode(customerId, null);
    }
  }
  const districtId = items[0]?.vendor?.districtId;
  const deliveryCharge = districtId ? await getDeliveryCharge(districtId, subtotal) : 0;
  const settings = await getAppSettings();
  const taxPercent = Number(settings.taxPercent ?? 0);
  const discount = couponPreview?.discount ?? 0;
  const taxable = Math.max(0, subtotal - discount);
  const tax = (taxable * taxPercent) / 100;
  const grandTotal = taxable + deliveryCharge + tax;

  const normalizedItems = items.map((item) => ({
    ...item,
    vendor: {
      ...item.vendor,
      isVerified: Boolean(
        item.vendor?.isVerified &&
          (!item.vendor.premiumExpiresAt || new Date(item.vendor.premiumExpiresAt) > new Date())
      ),
    },
  }));

  const byVendor: Record<string, typeof normalizedItems> = {};
  for (const item of normalizedItems) {
    if (!byVendor[item.vendorId]) byVendor[item.vendorId] = [];
    byVendor[item.vendorId].push(item);
  }
  return {
    items: normalizedItems,
    byVendor: Object.entries(byVendor).map(([vendorId, vendorItems]) => ({ vendorId, vendor: vendorItems[0].vendor, items: vendorItems })),
    summary: { subtotal, discount, deliveryCharge, tax, taxPercent, grandTotal, couponCode: couponPreview?.code ?? null },
  };
}
export async function addToCart(customerId: string, productId: string, quantity?: number) {
  const product = await prisma.product.findFirst({
    where: { id: productId, status: 'PUBLISHED', isActive: true },
    include: { inventory: true },
  });
  if (!product) throw new NotFoundError('Product not found');
  if (product.orderMode === 'ENQUIRY_ONLY') {
    throw new ValidationError('This product accepts bulk quote enquiries only. Tap Get Best Price.');
  }

  const moq = product.minOrderQty ?? 1;
  const existing = await prisma.cartItem.findUnique({
    where: { customerId_productId: { customerId, productId } },
  });

  const addQty = quantity ?? moq;
  const nextQty = (existing?.quantity ?? 0) + addQty;
  if (nextQty < moq) {
    throw new ValidationError(`Minimum order quantity for ${product.name} is ${moq}`);
  }
  if (!product.inventory || product.inventory.stock < nextQty) {
    throw new ValidationError('Insufficient stock');
  }

  return prisma.cartItem.upsert({
    where: { customerId_productId: { customerId, productId } },
    create: { customerId, productId, vendorId: product.vendorId, quantity: nextQty },
    update: { quantity: nextQty },
    include: { product: true },
  });
}

export async function updateCartItem(customerId: string, productId: string, quantity: number) {
  if (quantity <= 0) {
    await prisma.cartItem.deleteMany({ where: { customerId, productId } });
    return { deleted: true };
  }
  const product = await prisma.product.findFirst({ where: { id: productId }, include: { inventory: true } });
  if (!product) throw new NotFoundError('Product not found');
  const moq = product.minOrderQty ?? 1;
  if (quantity < moq) {
    throw new ValidationError(`Minimum order quantity for ${product.name} is ${moq}`);
  }
  if (!product?.inventory || product.inventory.stock < quantity) throw new ValidationError('Insufficient stock');
  return prisma.cartItem.update({ where: { customerId_productId: { customerId, productId } }, data: { quantity } });
}

export async function removeFromCart(customerId: string, productId: string) {
  await prisma.cartItem.deleteMany({ where: { customerId, productId } });
}

export async function applyCartCoupon(customerId: string, code: string) {
  const cartItems = await prisma.cartItem.findMany({ where: { customerId }, include: { product: true } });
  if (cartItems.length === 0) throw new ValidationError('Cart is empty');
  const subtotal = cartItems.reduce((s, i) => s + Number(i.product.sellingPrice) * i.quantity, 0);
  const vendorIds = Array.from(new Set(cartItems.map((i) => i.vendorId)));
  const categoryIds = Array.from(new Set(cartItems.map((i) => i.product.categoryId)));
  const { coupon, discount } = await validateCoupon(code, customerId, subtotal, vendorIds, categoryIds);
  await setCartCouponCode(customerId, coupon.code);
  return { code: coupon.code, discount, message: `Coupon applied — you save ₹${discount.toFixed(0)}` };
}

export async function removeCartCoupon(customerId: string) {
  await setCartCouponCode(customerId, null);
  return { removed: true };
}

export interface PreparedVendorGroup {
  vendorId: string;
  subtotal: number;
  discount: number;
  deliveryCharge: number;
  tax: number;
  grandTotal: number;
  items: Array<{
    productId: string;
    name: string;
    quantity: number;
    unitPrice: number;
    total: number;
  }>;
}

export async function validateAndPrepareCartCheckout(customerId: string, addressId: string, couponCode?: string) {
  const address = await prisma.address.findFirst({ where: { id: addressId, customerId } });
  if (!address) throw new NotFoundError('Address not found');

  const cartItems = await prisma.cartItem.findMany({
    where: { customerId },
    include: { product: { include: { inventory: true } }, vendor: { include: { area: { select: { latitude: true, longitude: true } } } } },
  });
  if (cartItems.length === 0) throw new ValidationError('Cart is empty');

  for (const item of cartItems) {
    if (!item.product.isActive || item.product.status !== 'PUBLISHED') {
      throw new ValidationError(`${item.product.name} is no longer available`);
    }
    const moq = item.product.minOrderQty ?? 1;
    if (item.quantity < moq) {
      throw new ValidationError(`Minimum order quantity for ${item.product.name} is ${moq}`);
    }
    if (!item.product.inventory || item.product.inventory.stock < item.quantity) {
      throw new ValidationError(`Insufficient stock for ${item.product.name}`);
    }
  }

  const byVendor = new Map<string, typeof cartItems>();
  for (const item of cartItems) {
    const list = byVendor.get(item.vendorId) ?? [];
    list.push(item);
    byVendor.set(item.vendorId, list);
  }

  for (const items of byVendor.values()) {
    const vendor = items[0].vendor;
    const vendorSubtotal = items.reduce((s, i) => s + Number(i.product.sellingPrice) * i.quantity, 0);
    const minOrder = Number(vendor.minOrderValue ?? 0);
    if (minOrder > 0 && vendorSubtotal < minOrder) {
      throw new ValidationError(
        `Minimum order for ${vendor.shopName} is ₹${minOrder.toFixed(0)}. Add ₹${(minOrder - vendorSubtotal).toFixed(0)} more.`
      );
    }
    const point = vendorLatLng(vendor);
    if (address.latitude != null && address.longitude != null && point) {
      const distance = calculateDistance(address.latitude, address.longitude, point.lat, point.lng);
      if (distance > vendor.deliveryRadius) {
        throw new ValidationError(`${vendor.shopName} does not deliver to this address`);
      }
    }
  }

  const cartSubtotal = cartItems.reduce((s, i) => s + Number(i.product.sellingPrice) * i.quantity, 0);
  const appliedCode = couponCode ?? (await getCartCouponCode(customerId)) ?? undefined;
  let totalDiscount = 0;
  let couponRecord: { id: string; code: string } | null = null;
  if (appliedCode) {
    const vendorIds = Array.from(byVendor.keys());
    const categoryIds = Array.from(new Set(cartItems.map((i) => i.product.categoryId)));
    const validated = await validateCoupon(appliedCode, customerId, cartSubtotal, vendorIds, categoryIds);
    totalDiscount = validated.discount;
    couponRecord = { id: validated.coupon.id, code: validated.coupon.code };
  }

  const districtId = cartItems[0].vendor.districtId;
  const deliveryChargeTotal = await getDeliveryCharge(districtId, cartSubtotal);
  const settings = await getAppSettings();
  const taxPercent = Number(settings.taxPercent ?? 0);
  const taxable = Math.max(0, cartSubtotal - totalDiscount);
  const taxTotal = (taxable * taxPercent) / 100;
  const grandTotalAll = taxable + deliveryChargeTotal + taxTotal;

  const vendorCount = byVendor.size;
  const vendorGroups: PreparedVendorGroup[] = [];
  for (const [vendorId, items] of byVendor) {
    const subtotal = items.reduce((s, i) => s + Number(i.product.sellingPrice) * i.quantity, 0);
    const share = cartSubtotal > 0 ? subtotal / cartSubtotal : 1 / vendorCount;
    const discount = totalDiscount * share;
    const deliveryCharge = deliveryChargeTotal * share;
    const tax = taxTotal * share;
    const grandTotal = subtotal - discount + deliveryCharge + tax;
    vendorGroups.push({
      vendorId,
      subtotal,
      discount,
      deliveryCharge,
      tax,
      grandTotal,
      items: items.map((i) => ({
        productId: i.productId,
        name: i.product.name,
        quantity: i.quantity,
        unitPrice: Number(i.product.sellingPrice),
        total: Number(i.product.sellingPrice) * i.quantity,
      })),
    });
  }

  return {
    address,
    vendorGroups,
    couponRecord,
    summary: {
      subtotal: cartSubtotal,
      discount: totalDiscount,
      deliveryCharge: deliveryChargeTotal,
      tax: taxTotal,
      grandTotal: grandTotalAll,
    },
  };
}

export async function fulfillOrdersInTransaction(
  tx: Prisma.TransactionClient,
  params: {
    customerId: string;
    addressId: string;
    paymentId: string;
    vendorGroups: PreparedVendorGroup[];
    couponRecord: { id: string; code: string } | null;
  },
) {
  const orders = [];
  for (const group of params.vendorGroups) {
    const orderNumber = `ORD-${Date.now()}-${randomBytes(3).toString('hex')}`;
    const order = await tx.order.create({
      data: {
        orderNumber,
        customerId: params.customerId,
        vendorId: group.vendorId,
        addressId: params.addressId,
        paymentId: params.paymentId,
        subtotal: group.subtotal,
        discount: group.discount,
        deliveryCharge: group.deliveryCharge,
        tax: group.tax,
        grandTotal: group.grandTotal,
        couponCode: params.couponRecord?.code,
        status: 'PLACED',
        items: {
          create: group.items.map((i) => ({
            productId: i.productId,
            name: i.name,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            total: i.total,
          })),
        },
      },
      include: { items: true, vendor: { select: { shopName: true } } },
    });

    for (const item of group.items) {
      const stockUpdate = await tx.inventory.updateMany({
        where: { productId: item.productId, stock: { gte: item.quantity } },
        data: { stock: { decrement: item.quantity } },
      });
      if (stockUpdate.count === 0) {
        throw new ValidationError(`Insufficient stock for ${item.name}`);
      }
    }

    await tx.notification.create({
      data: {
        vendorId: group.vendorId,
        type: 'ORDER',
        title: 'New order received',
        body: `Order ${orderNumber} — ₹${Number(group.grandTotal).toFixed(0)}`,
        data: { orderId: order.id },
      },
    });

    orders.push(order);
  }

  if (params.couponRecord) {
    const usedCount = await tx.customerCoupon.count({
      where: { customerId: params.customerId, couponId: params.couponRecord.id },
    });
    if (usedCount === 0) {
      await tx.coupon.update({ where: { id: params.couponRecord.id }, data: { usedCount: { increment: 1 } } });
      await tx.customerCoupon.create({ data: { customerId: params.customerId, couponId: params.couponRecord.id } });
    }
  }

  await tx.cartItem.deleteMany({ where: { customerId: params.customerId } });
  await setCartCouponCode(params.customerId, null);
  return orders;
}

export async function finalizeOrderPostCommit(orders: any[]) {
  await cacheDelPattern('home:feed:*');
  for (const order of orders) {
    notifyNewOrderPlaced(order).catch((e) => console.error('[Notification Error]:', e));
  }
}

export async function computeWalletSplit(customerId: string, grandTotal: number, useWallet?: boolean) {
  if (!useWallet || grandTotal <= 0) {
    return { walletAmount: 0, payableAmount: grandTotal };
  }
  const paymentCfg = await getPublicPaymentConfig();
  if (!paymentCfg.walletEnabled) {
    return { walletAmount: 0, payableAmount: grandTotal };
  }
  const wallet = await prisma.wallet.findUnique({
    where: { customerId },
    select: { balance: true },
  });
  const available = Math.max(0, Number(wallet?.balance ?? 0));
  const walletAmount = Math.min(available, grandTotal);
  const payableAmount = Math.max(0, Number((grandTotal - walletAmount).toFixed(2)));
  return { walletAmount: Number(walletAmount.toFixed(2)), payableAmount };
}

export async function debitWalletForOrderInTx(
  tx: Prisma.TransactionClient,
  customerId: string,
  walletAmount: number,
  reference: string,
  description: string,
) {
  if (walletAmount <= 0) return;
  const updated = await tx.wallet.updateMany({
    where: { customerId, balance: { gte: walletAmount } },
    data: { balance: { decrement: walletAmount } },
  });
  if (updated.count === 0) {
    throw new ValidationError('Insufficient wallet balance for order redemption');
  }
  const wallet = await tx.wallet.findUnique({ where: { customerId }, select: { id: true } });
  if (wallet) {
    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: 'ORDER_DEBIT',
        amount: -walletAmount,
        description,
        reference,
      },
    });
  }
}

// ─── Checkout (split orders per vendor) ────────────────────────────────────────
export async function checkout(
  customerId: string,
  addressId: string,
  paymentMethod: 'COD' | 'RAZORPAY' | 'WALLET' = 'RAZORPAY',
  couponCode?: string,
  useWallet = false,
) {
  const paymentCfg = await getPublicPaymentConfig();
  const prepared = await validateAndPrepareCartCheckout(customerId, addressId, couponCode);
  const shouldUseWallet = paymentMethod === 'WALLET' || Boolean(useWallet);
  const split = await computeWalletSplit(customerId, prepared.summary.grandTotal, shouldUseWallet);

  if (paymentMethod === 'WALLET') {
    if (!paymentCfg.walletEnabled) {
      throw new ValidationError('Wallet payments are currently disabled by admin.');
    }
    if (split.payableAmount > 0) {
      throw new ValidationError('Wallet balance is insufficient to cover full order. Please pay the remaining amount via Razorpay.');
    }
  } else if (paymentMethod === 'COD') {
    if (paymentCfg.onlineOnly || !paymentCfg.codEnabled) {
      throw new ValidationError('Cash on Delivery is disabled. Customers must complete payment online via Razorpay.');
    }
  } else {
    throw new ValidationError('For online payment, please complete checkout via Razorpay.');
  }

  const paymentRef = `${paymentMethod === 'WALLET' ? 'wal' : 'pay'}_${randomBytes(8).toString('hex')}`;
  const isFullWallet = split.walletAmount > 0 && split.payableAmount === 0;
  const resolvedMethod = isFullWallet ? 'WALLET' : split.walletAmount > 0 ? 'COD_WALLET' : 'COD';
  const resolvedStatus = isFullWallet ? 'PAID' : 'PENDING';

  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.payment.create({
      data: {
        reference: paymentRef,
        customerId,
        amount: isFullWallet ? split.walletAmount : split.payableAmount,
        method: resolvedMethod,
        status: resolvedStatus,
      },
    });

    if (split.walletAmount > 0) {
      await debitWalletForOrderInTx(
        tx,
        customerId,
        split.walletAmount,
        paymentRef,
        `Order payment via Wallet (${isFullWallet ? 'Full' : 'Partial'})`,
      );
    }

    const orders = await fulfillOrdersInTransaction(tx, {
      customerId,
      addressId,
      paymentId: payment.id,
      vendorGroups: prepared.vendorGroups,
      couponRecord: prepared.couponRecord,
    });

    return { payment, orders, summary: { ...prepared.summary, walletUsed: split.walletAmount, payableAmount: split.payableAmount } };
  });

  await finalizeOrderPostCommit(result.orders);

  createAuditLog({
    actorType: 'CUSTOMER',
    actorId: customerId,
    action: isFullWallet ? 'ORDER_PAID_WALLET' : 'ORDER_PLACED_COD',
    entityType: 'ORDER',
    entityId: result.orders[0]?.id ?? result.payment.id,
    details: {
      paymentRef,
      method: resolvedMethod,
      grandTotal: prepared.summary.grandTotal,
      walletUsed: split.walletAmount,
      orderNumbers: result.orders.map((o: any) => o.orderNumber),
    },
  }).catch(() => {});

  return result;
}
// ─── Orders ────────────────────────────────────────────────────────────────────
export async function listCustomerOrders(customerId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    prisma.order.findMany({ 
      where: { customerId }, 
      skip, 
      take: limit, 
      select: {
        id: true,
        orderNumber: true,
        status: true,
        grandTotal: true,
        createdAt: true,
        vendor: { select: { shopName: true } }, 
        payment: { select: { status: true, method: true, amount: true, razorpayPayId: true } },
        reviews: { take: 1, select: { id: true, rating: true, comment: true } },
        items: { select: { id: true, name: true, quantity: true, unitPrice: true, total: true } }
      }, 
      orderBy: { createdAt: 'desc' } 
    }),
    prisma.order.count({ where: { customerId } }),
  ]);
  return { items, total, page, limit };
}

export async function getOrder(customerId: string, orderId: string) {
  const order = await prisma.order.findFirst({ 
    where: { id: orderId, customerId }, 
    select: {
      id: true,
      orderNumber: true,
      status: true,
      subtotal: true,
      deliveryCharge: true,
      tax: true,
      discount: true,
      grandTotal: true,
      createdAt: true,
      cancelReason: true,
      cancelledAt: true,
      vendor: { select: { shopName: true, logoUrl: true, address: true } },
      address: { select: { label: true, line1: true, city: true, pincode: true } },
      payment: { select: { status: true, method: true, amount: true, razorpayPayId: true } },
      reviews: { take: 1, select: { id: true, rating: true, comment: true, createdAt: true } },
      items: { select: { id: true, name: true, quantity: true, unitPrice: true, total: true, productId: true } }
    } 
  });
  if (!order) throw new NotFoundError('Order not found');
  return order;
}

export async function cancelOrder(customerId: string, orderId: string, reason?: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, customerId, status: { in: ['PLACED', 'CONFIRMED'] } },
    include: { items: true },
  });
  if (!order) throw new ValidationError('Order cannot be cancelled');

  return prisma.$transaction(async (tx) => {
    for (const item of order.items) {
      await tx.inventory.update({
        where: { productId: item.productId },
        data: { stock: { increment: item.quantity } },
      });
    }
    return tx.order.update({
      where: { id: orderId },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason },
    });
  });
}
// ─── Profile & Addresses ───────────────────────────────────────────────────────
export async function getProfile(customerId: string) {
  return prisma.customer.findUnique({ 
    where: { id: customerId }, 
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      avatarUrl: true,
      addresses: { select: { id: true, label: true, line1: true, city: true, pincode: true, isDefault: true } },
      wallet: { select: { balance: true } }
    } 
  });
}

export async function updateProfile(customerId: string, data: { name?: string; email?: string }) {
  const payload: { name?: string; email?: string | null } = {};
  if (data.name !== undefined) payload.name = data.name.trim();
  if (data.email !== undefined) payload.email = data.email.trim() || null;
  return prisma.customer.update({ where: { id: customerId }, data: payload });
}

export async function listAddresses(customerId: string) {
  return prisma.address.findMany({ where: { customerId } });
}

export async function createAddress(
  customerId: string,
  data: {
    label: string;
    line1: string;
    line2?: string | null;
    city: string;
    state: string;
    pincode: string;
    lat?: number | null;
    lng?: number | null;
    isDefault?: boolean;
  }
) {
  if (data.isDefault) {
    await prisma.address.updateMany({ where: { customerId }, data: { isDefault: false } });
  }
  return prisma.address.create({
    data: {
      customerId,
      label: data.label.trim(),
      line1: data.line1.trim(),
      line2: data.line2?.trim() || null,
      city: data.city.trim(),
      state: data.state.trim(),
      pincode: data.pincode.trim(),
      latitude: data.lat ?? null,
      longitude: data.lng ?? null,
      isDefault: data.isDefault ?? false,
    },
  });
}

export async function updateAddress(
  customerId: string,
  addressId: string,
  data: {
    label?: string;
    line1?: string;
    line2?: string | null;
    city?: string;
    state?: string;
    pincode?: string;
    lat?: number | null;
    lng?: number | null;
    isDefault?: boolean;
  }
) {
  const existing = await prisma.address.findFirst({ where: { id: addressId, customerId } });
  if (!existing) throw new NotFoundError('Address not found');
  if (data.isDefault) {
    await prisma.address.updateMany({ where: { customerId }, data: { isDefault: false } });
  }
  return prisma.address.update({
    where: { id: addressId },
    data: {
      ...(data.label !== undefined && { label: data.label.trim() }),
      ...(data.line1 !== undefined && { line1: data.line1.trim() }),
      ...(data.line2 !== undefined && { line2: data.line2?.trim() || null }),
      ...(data.city !== undefined && { city: data.city.trim() }),
      ...(data.state !== undefined && { state: data.state.trim() }),
      ...(data.pincode !== undefined && { pincode: data.pincode.trim() }),
      ...(data.lat !== undefined && { latitude: data.lat }),
      ...(data.lng !== undefined && { longitude: data.lng }),
      ...(data.isDefault !== undefined && { isDefault: data.isDefault }),
    },
  });
}

export async function deleteAddress(customerId: string, addressId: string) {
  const existing = await prisma.address.findFirst({ where: { id: addressId, customerId } });
  if (!existing) throw new NotFoundError('Address not found');
  await prisma.address.delete({ where: { id: addressId } });
}

export async function lookupPincode(pincode: string) {
  try {
    const res = await fetch(`https://api.postalpincode.in/pincode/${pincode}`);
    const data = await res.json() as any[];
    if (data && data[0] && data[0].Status === 'Success' && data[0].PostOffice?.length > 0) {
      const po = data[0].PostOffice[0];
      return { district: po.District, state: po.State };
    }
  } catch (err) {
    // Fallback if API fails
  }
  return { district: 'Unknown', state: 'Tamil Nadu' };
}
// ─── Wishlist ──────────────────────────────────────────────────────────────────
export async function getWishlist(customerId: string) {
  return prisma.wishlist.findMany({ 
    where: { customerId }, 
    select: {
      id: true,
      productId: true,
      product: { 
        select: { 
          id: true, 
          name: true, 
          sellingPrice: true, 
          mrp: true, 
          images: { take: 1, select: { url: true } } 
        } 
      }
    } 
  });
}

export async function addWishlist(customerId: string, productId: string) {
  return prisma.wishlist.upsert({ where: { customerId_productId: { customerId, productId } }, create: { customerId, productId }, update: {} });
}

export async function removeWishlist(customerId: string, productId: string) {
  await prisma.wishlist.deleteMany({ where: { customerId, productId } });
}

// ─── Reviews ───────────────────────────────────────────────────────────────────
export async function createReview(customerId: string, orderId: string, rating: number, comment?: string, productId?: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, customerId, status: 'DELIVERED' },
    include: { customer: { select: { name: true, phone: true } } },
  });
  if (!order) throw new ValidationError('Can only review delivered orders');
  const existing = await prisma.review.findFirst({ where: { orderId, customerId } });
  if (existing) throw new ValidationError('Already reviewed');

  const review = await prisma.$transaction(async (tx) => {
    const created = await tx.review.create({
      data: { customerId, orderId, rating, comment: comment?.trim() || null, productId, vendorId: order.vendorId },
    });

    const stats = await tx.review.aggregate({
      where: { vendorId: order.vendorId },
      _avg: { rating: true },
      _count: true,
    });

    await tx.vendor.update({
      where: { id: order.vendorId },
      data: {
        rating: Number((stats._avg.rating ?? rating).toFixed(2)),
        ratingCount: stats._count,
      },
    });

    return created;
  });

  await cacheDelPattern('home:feed:*');

  const custLabel = order.customer?.name?.trim() || `Customer ••••${(order.customer?.phone || '').slice(-4)}`;
  sendNotification({
    vendorId: order.vendorId,
    type: 'NEW_REVIEW',
    title: `⭐ New ${rating}-Star Review Received!`,
    body: `${custLabel} rated Order #${order.orderNumber}${comment?.trim() ? `: "${comment.trim().slice(0, 80)}"` : ''}`,
    data: { orderId: order.id, reviewId: review.id, rating },
  }).catch(() => {});

  createAuditLog({
    actorType: 'CUSTOMER',
    actorId: customerId,
    actorName: custLabel,
    action: 'ORDER_REVIEWED',
    entityType: 'ORDER',
    entityId: order.id,
    details: { reviewId: review.id, vendorId: order.vendorId, rating },
  }).catch(() => {});

  return review;
}

// ─── Bulk Enquiries / Quotes (IndiaMART Style) ─────────────────────────────────

export async function createBulkEnquiry(
  customerId: string | undefined,
  data: {
    vendorId?: string;
    productId?: string;
    fromCart?: boolean;
    buyerName?: string;
    buyerPhone?: string;
    quantity?: number;
    unit?: string;
    expectedPrice?: number | null;
    message?: string;
  },
) {
  let buyerName = (data.buyerName || '').trim();
  let buyerPhone = (data.buyerPhone || '').trim();

  if (customerId && (!buyerName || !buyerPhone)) {
    const cust = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { name: true, phone: true },
    });
    if (!buyerName) buyerName = cust?.name || `Buyer ${cust?.phone || ''}`.trim();
    if (!buyerPhone) buyerPhone = cust?.phone || '';
  }

  if (!buyerPhone || buyerPhone.length < 10) {
    throw new ValidationError('Valid buyer phone number is required');
  }
  if (!buyerName) buyerName = `Buyer (${buyerPhone})`;

  // Case 1: Bulk Quote Request from Cart (groups items per vendor)
  if (data.fromCart) {
    if (!customerId) throw new ValidationError('Please login to send cart quote');
    const cartItems = await prisma.cartItem.findMany({
      where: { customerId, ...(data.vendorId ? { vendorId: data.vendorId } : {}) },
      include: {
        product: { select: { id: true, name: true, unit: true, sellingPrice: true, wholesalePrice: true } },
        vendor: { select: { id: true, shopName: true } },
      },
    });
    if (cartItems.length === 0) throw new ValidationError('Your cart is empty');

    const byVendor: Record<string, typeof cartItems> = {};
    for (const ci of cartItems) {
      (byVendor[ci.vendorId] ??= []).push(ci);
    }

    const createdEnquiries = [];
    for (const [vId, vItems] of Object.entries(byVendor)) {
      const totalQty = vItems.reduce((sum, i) => sum + i.quantity, 0);
      const itemsJson = vItems.map((i) => ({
        productId: i.productId,
        name: i.product.name,
        quantity: i.quantity,
        unit: i.product.unit,
        price: Number(i.product.sellingPrice),
      }));
      const itemSummary = vItems.map((i) => `${i.product.name} (${i.quantity} ${i.product.unit})`).join(', ');
      const enq = await prisma.bulkEnquiry.create({
        data: {
          customerId,
          vendorId: vId,
          productId: vItems.length === 1 ? vItems[0].productId : null,
          buyerName,
          buyerPhone,
          quantity: totalQty,
          unit: 'items',
          expectedPrice: data.expectedPrice ?? null,
          message: data.message?.trim() || `Cart Bulk Quote Request: ${itemSummary}`,
          items: itemsJson as any,
          status: 'NEW',
        },
      });
      createdEnquiries.push(enq);

      sendNotification({
        vendorId: vId,
        type: 'NEW_ENQUIRY',
        title: '📩 New Bulk Quote Request!',
        body: `${buyerName} (${buyerPhone}) requested a bulk quote for ${vItems.length} item(s): ${itemSummary}`,
        data: { enquiryId: enq.id },
      }).catch(() => {});
    }

    return createdEnquiries.length === 1 ? createdEnquiries[0] : createdEnquiries;
  }

  // Case 2: Single Product / Vendor Direct Enquiry ("Get Best Price")
  let resolvedVendorId = data.vendorId;
  let productName = '';
  let resolvedUnit = data.unit || 'units';

  if (data.productId) {
    const product = await prisma.product.findUnique({
      where: { id: data.productId },
      select: { id: true, name: true, vendorId: true, unit: true },
    });
    if (!product) throw new NotFoundError('Product not found');
    resolvedVendorId = product.vendorId;
    productName = product.name;
    resolvedUnit = data.unit || product.unit || 'units';
  }

  if (!resolvedVendorId) throw new ValidationError('vendorId or productId is required');

  const qty = Math.max(1, Number(data.quantity) || 1);
  const enq = await prisma.bulkEnquiry.create({
    data: {
      customerId: customerId || null,
      vendorId: resolvedVendorId,
      productId: data.productId || null,
      buyerName,
      buyerPhone,
      quantity: qty,
      unit: resolvedUnit,
      expectedPrice: data.expectedPrice != null && !isNaN(Number(data.expectedPrice)) ? Number(data.expectedPrice) : null,
      message: data.message?.trim() || null,
      status: 'NEW',
    },
  });

  const itemDesc = productName ? `${qty} ${resolvedUnit} of ${productName}` : `bulk order (${qty} ${resolvedUnit})`;
  sendNotification({
    vendorId: resolvedVendorId,
    type: 'NEW_ENQUIRY',
    title: '📩 New Bulk Enquiry (Lead)!',
    body: `${buyerName} (${buyerPhone}) asked for Best Price on ${itemDesc}`,
    data: { enquiryId: enq.id, productId: data.productId },
  }).catch(() => {});

  return enq;
}

export async function listCustomerEnquiries(customerId: string) {
  const list = await prisma.bulkEnquiry.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: {
      vendor: { select: { id: true, shopName: true, phone: true, isVerified: true, premiumExpiresAt: true } },
      product: { select: { id: true, name: true, unit: true, sellingPrice: true, images: { take: 1, select: { url: true } } } },
    },
  });
  return list.map((enq) => ({
    ...enq,
    vendor: enq.vendor
      ? {
          ...enq.vendor,
          isVerified: Boolean(
            enq.vendor.isVerified &&
              (!enq.vendor.premiumExpiresAt || new Date(enq.vendor.premiumExpiresAt) > new Date())
          ),
        }
      : enq.vendor,
  }));
}

// ─── Notifications ─────────────────────────────────────────────────────────────
export async function getNotifications(customerId: string) {
  return prisma.notification.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 50 });
}

export async function markNotificationRead(customerId: string, id: string) {
  return prisma.notification.updateMany({ where: { id, customerId }, data: { isRead: true } });
}

// ─── Support ───────────────────────────────────────────────────────────────────
export async function createTicket(customerId: string, subject: string, message: string, orderId?: string) {
  return prisma.supportTicket.create({ data: { customerId, subject, message, orderId } });
}

export async function listTickets(customerId: string) {
  return prisma.supportTicket.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' } });
}

export async function getCustomerCoupons(customerId: string) {
  const coupons = await prisma.coupon.findMany({ where: { isActive: true }, take: 20 });
  const used = await prisma.customerCoupon.findMany({ where: { customerId }, select: { couponId: true } });
  const usedIds = new Set(used.map((u) => u.couponId));
  return coupons.map((c) => ({ ...c, alreadyUsed: usedIds.has(c.id) }));
}
// ─── Wallet ────────────────────────────────────────────────────────────────────
export async function getWallet(customerId: string) {
  const { ensureCustomerReferralCode, getReferralSettings } = await import('../referral/referral.service.js');
  const [referralCode, settings, wallet, withdrawals] = await Promise.all([
    ensureCustomerReferralCode(customerId),
    getReferralSettings(),
    prisma.wallet.findUnique({
      where: { customerId },
      select: {
        id: true,
        balance: true,
        transactions: {
          orderBy: { createdAt: 'desc' },
          take: 30,
          select: { id: true, type: true, amount: true, reference: true, description: true, createdAt: true },
        },
      },
    }),
    prisma.walletWithdrawalRequest.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
  ]);
  return {
    balance: Number(wallet?.balance ?? 0),
    transactions: (wallet?.transactions ?? []).map((t) => ({ ...t, amount: Number(t.amount) })),
    referralCode,
    minWithdrawalAmount: settings.minWithdrawalAmount,
    withdrawals: withdrawals.map((w) => ({ ...w, amount: Number(w.amount) })),
  };
}

// ─── Static pages ──────────────────────────────────────────────────────────────
export async function getStaticPage(slug: string) {
  const page = await prisma.staticPage.findUnique({ where: { slug, isActive: true } });
  if (!page) throw new NotFoundError('Page not found');
  return page;
}

// ─── Payment webhook (Razorpay stub) ─────────────────────────────────────────────
export async function handlePaymentWebhook(payload: { reference?: string; razorpayPayId?: string; status?: string }) {
  const { reference, razorpayPayId, status } = payload;
  if (!reference) throw new ValidationError('Missing payment reference');
  const payment = await prisma.payment.findUnique({ where: { reference } });
  if (!payment) throw new NotFoundError('Payment not found');
  if (payment.status === 'PAID') return payment;
  return prisma.payment.update({
    where: { reference },
    data: {
      status: status === 'failed' ? 'FAILED' : 'PAID',
      razorpayPayId: razorpayPayId ?? payment.razorpayPayId,
    },
  });
}

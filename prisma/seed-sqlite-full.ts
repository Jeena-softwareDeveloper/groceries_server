import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

// ─── Category & Subcategory Seed Data (with crisp icon / photo URLs) ──────────

const CATEGORY_DATA = [
  {
    name: "Men's Clothing",
    slug: 'mens-clothing',
    sortOrder: 1,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/892/892458.png',
    children: [
      { name: 'Casual Shirts', slug: 'casual-shirts', imageUrl: 'https://images.unsplash.com/photo-1596755094514-f87e34085b2c?auto=format&fit=crop&w=300&q=80' },
      { name: 'Traditional Dhotis', slug: 'traditional-dhotis', imageUrl: 'https://images.unsplash.com/photo-1523381210434-271e8be1f52b?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Ayurveda & Pooja',
    slug: 'ayurveda-pooja',
    sortOrder: 2,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/2917/2917995.png',
    children: [
      { name: 'Pooja Essentials', slug: 'pooja-essentials', imageUrl: 'https://images.unsplash.com/photo-1606293926075-69a00dbfde81?auto=format&fit=crop&w=300&q=80' },
      { name: 'Herbal & Ayurveda', slug: 'herbal-ayurveda', imageUrl: 'https://images.unsplash.com/photo-1540420773420-3366772f4999?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Water & Plates',
    slug: 'water-plates',
    sortOrder: 3,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3105/3105807.png',
    children: [
      { name: 'Water Cans & Bottles', slug: 'water-cans-bottles', imageUrl: 'https://images.unsplash.com/photo-1548839140-29a749e1cf4d?auto=format&fit=crop&w=300&q=80' },
      { name: 'Areca & Paper Plates', slug: 'areca-paper-plates', imageUrl: 'https://images.unsplash.com/photo-1584346133934-a3afd2a33c4c?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Flowers',
    slug: 'flowers',
    sortOrder: 4,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/2926/2926754.png',
    children: [
      { name: 'Pooja Garlands', slug: 'pooja-garlands', imageUrl: 'https://images.unsplash.com/photo-1490750967868-88aa4486c946?auto=format&fit=crop&w=300&q=80' },
      { name: 'Fresh Bouquets', slug: 'fresh-bouquets', imageUrl: 'https://images.unsplash.com/photo-1519378058457-4c29a0a2efac?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Finance',
    slug: 'finance',
    sortOrder: 5,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/2830/2830284.png',
    children: [],
  },
  {
    name: 'Women & Kids',
    slug: 'women-kids',
    sortOrder: 6,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3050/3050253.png',
    children: [
      { name: 'Ethnic Wear', slug: 'ethnic-wear', imageUrl: 'https://images.unsplash.com/photo-1583391733956-3750e0ff4e8b?auto=format&fit=crop&w=300&q=80' },
      { name: 'Kids Wear', slug: 'kids-wear', imageUrl: 'https://images.unsplash.com/photo-1519238263530-99bdd11df2ea?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Beauty',
    slug: 'beauty',
    sortOrder: 7,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3163/3163218.png',
    children: [
      { name: 'Skin Care', slug: 'skin-care', imageUrl: 'https://images.unsplash.com/photo-1556228720-195a672e8a03?auto=format&fit=crop&w=300&q=80' },
      { name: 'Hair Care', slug: 'hair-care', imageUrl: 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Steel',
    slug: 'steel',
    sortOrder: 8,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3081/3081559.png',
    children: [
      { name: 'Kitchen Utensils', slug: 'kitchen-utensils', imageUrl: 'https://images.unsplash.com/photo-1584990347449-a8f1f4155e7b?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Wood',
    slug: 'wood',
    sortOrder: 9,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/2534/2534183.png',
    children: [],
  },
  {
    name: 'Restaurants',
    slug: 'restaurants',
    sortOrder: 10,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3448/3448609.png',
    children: [
      { name: 'South Indian Meals', slug: 'south-indian-meals', imageUrl: 'https://images.unsplash.com/photo-1589301760014-d929f3979dbc?auto=format&fit=crop&w=300&q=80' },
      { name: 'Sweets & Savories', slug: 'sweets-savories', imageUrl: 'https://images.unsplash.com/photo-1601050690597-df0568f70950?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Groceries',
    slug: 'groceries',
    sortOrder: 11,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3724/3724788.png',
    children: [
      { name: 'Dairy', slug: 'dairy', imageUrl: 'https://images.unsplash.com/photo-1550583724-b2692b85b150?auto=format&fit=crop&w=300&q=80' },
      { name: 'Snacks', slug: 'snacks', imageUrl: 'https://images.unsplash.com/photo-1621939514649-280e2ee25f60?auto=format&fit=crop&w=300&q=80' },
      { name: 'Rice & Atta', slug: 'rice-and-atta', imageUrl: 'https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=300&q=80' },
      { name: 'Dals & Pulses', slug: 'dals-and-pulses', imageUrl: 'https://images.unsplash.com/photo-1515543904379-3d7570072c62?auto=format&fit=crop&w=300&q=80' },
      { name: 'Cooking Oils', slug: 'cooking-oils', imageUrl: 'https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=300&q=80' },
      { name: 'Spices & Masalas', slug: 'spices-and-masalas', imageUrl: 'https://images.unsplash.com/photo-1596040033229-a9821ebd058d?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Fruits & Veg',
    slug: 'fruits-veg',
    sortOrder: 12,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3194/3194591.png',
    children: [
      { name: 'Fresh Fruits', slug: 'fresh-fruits', imageUrl: 'https://images.unsplash.com/photo-1610832958506-aa56368176cf?auto=format&fit=crop&w=300&q=80' },
      { name: 'Fresh Vegetables', slug: 'fresh-vegetables', imageUrl: 'https://images.unsplash.com/photo-1566385101042-1a0aa0c1268c?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Dairy & Bakery',
    slug: 'dairy-bakery',
    sortOrder: 13,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3014/3014527.png',
    children: [
      { name: 'Milk & Curd', slug: 'milk-and-curd', imageUrl: 'https://images.unsplash.com/photo-1550583724-b2692b85b150?auto=format&fit=crop&w=300&q=80' },
      { name: 'Breads & Eggs', slug: 'breads-and-eggs', imageUrl: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Meat & Seafood',
    slug: 'meat-seafood',
    sortOrder: 14,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/3143/3143643.png',
    children: [
      { name: 'Fresh Chicken', slug: 'fresh-chicken', imageUrl: 'https://images.unsplash.com/photo-1604503468506-a8da13d82791?auto=format&fit=crop&w=300&q=80' },
      { name: 'Fresh Fish', slug: 'fresh-fish', imageUrl: 'https://images.unsplash.com/photo-1519708227418-c8fd9a32b7a2?auto=format&fit=crop&w=300&q=80' },
    ],
  },
  {
    name: 'Snacks & Drinks',
    slug: 'snacks-drinks',
    sortOrder: 15,
    imageUrl: 'https://cdn-icons-png.flaticon.com/512/2738/2738730.png',
    children: [
      { name: 'Tea & Coffee', slug: 'tea-and-coffee', imageUrl: 'https://images.unsplash.com/photo-1559525839-b184a4d698c7?auto=format&fit=crop&w=300&q=80' },
      { name: 'Cold Drinks', slug: 'cold-drinks', imageUrl: 'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?auto=format&fit=crop&w=300&q=80' },
    ],
  },
];

// ─── Product Image Keyword Fallback Map ───────────────────────────────────────

const PRODUCT_IMAGE_KEYWORDS: Array<{ keyword: string; url: string }> = [
  { keyword: 'milk', url: 'https://images.unsplash.com/photo-1550583724-b2692b85b150?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'curd', url: 'https://images.unsplash.com/photo-1488477181946-6428a0291777?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'bread', url: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'lays', url: 'https://images.unsplash.com/photo-1566478989037-e924e5020a1f?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'tomato', url: 'https://images.unsplash.com/photo-1546470427-e26264be0b11?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'rice', url: 'https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'atta', url: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'oil', url: 'https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'dal', url: 'https://images.unsplash.com/photo-1515543904379-3d7570072c62?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'masala', url: 'https://images.unsplash.com/photo-1596040033229-a9821ebd058d?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'flower', url: 'https://images.unsplash.com/photo-1490750967868-88aa4486c946?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'jasmine', url: 'https://images.unsplash.com/photo-1490750967868-88aa4486c946?auto=format&fit=crop&w=500&q=80' },
  { keyword: 'test', url: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=500&q=80' },
];

const VENDOR_IMAGES = [
  {
    logoUrl: 'https://images.unsplash.com/photo-1534723452862-4c874018d66d?auto=format&fit=crop&w=300&q=80',
    bannerUrl: 'https://images.unsplash.com/photo-1534723452862-4c874018d66d?auto=format&fit=crop&w=900&q=80',
  },
  {
    logoUrl: 'https://images.unsplash.com/photo-1578916171728-46686eac8d58?auto=format&fit=crop&w=300&q=80',
    bannerUrl: 'https://images.unsplash.com/photo-1578916171728-46686eac8d58?auto=format&fit=crop&w=900&q=80',
  },
  {
    logoUrl: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=300&q=80',
    bannerUrl: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=900&q=80',
  },
  {
    logoUrl: 'https://images.unsplash.com/photo-1604719312566-8912e9227c6a?auto=format&fit=crop&w=300&q=80',
    bannerUrl: 'https://images.unsplash.com/photo-1604719312566-8912e9227c6a?auto=format&fit=crop&w=900&q=80',
  },
  {
    logoUrl: 'https://images.unsplash.com/photo-1488459716781-31db52582fe9?auto=format&fit=crop&w=300&q=80',
    bannerUrl: 'https://images.unsplash.com/photo-1488459716781-31db52582fe9?auto=format&fit=crop&w=900&q=80',
  },
  {
    logoUrl: 'https://images.unsplash.com/photo-1588964895597-cfccd6e2dbf9?auto=format&fit=crop&w=300&q=80',
    bannerUrl: 'https://images.unsplash.com/photo-1588964895597-cfccd6e2dbf9?auto=format&fit=crop&w=900&q=80',
  },
];

async function upsertProductWithImage(
  vendorId: string,
  categoryId: string,
  subCategoryId: string | null,
  p: {
    name: string;
    slug: string;
    brand?: string;
    description: string;
    mrp: number;
    sellingPrice: number;
    wholesalePrice?: number;
    minOrderQty?: number;
    unit: string;
    weight?: string;
    tags?: string;
    stock?: number;
    imageUrl: string;
  },
) {
  const existing = await prisma.product.findUnique({
    where: { vendorId_slug: { vendorId, slug: p.slug } },
    include: { images: true, inventory: true },
  });

  if (existing) {
    const updated = await prisma.product.update({
      where: { id: existing.id },
      data: {
        categoryId,
        subCategoryId,
        name: p.name,
        brand: p.brand ?? existing.brand,
        description: p.description,
        mrp: p.mrp,
        sellingPrice: p.sellingPrice,
        wholesalePrice: p.wholesalePrice ?? p.sellingPrice,
        minOrderQty: p.minOrderQty ?? 1,
        unit: p.unit,
        weight: p.weight ?? null,
        tags: p.tags ?? null,
        status: 'PUBLISHED',
        isActive: true,
      },
    });
    if (existing.images.length === 0) {
      await prisma.productImage.create({
        data: { productId: existing.id, url: p.imageUrl, isPrimary: true, sortOrder: 0 },
      });
    }
    if (!existing.inventory) {
      await prisma.inventory.create({
        data: { productId: existing.id, stock: p.stock ?? 100, reorderLevel: 10 },
      });
    }
    return updated;
  }

  const created = await prisma.product.create({
    data: {
      vendorId,
      categoryId,
      subCategoryId,
      name: p.name,
      slug: p.slug,
      brand: p.brand ?? null,
      description: p.description,
      mrp: p.mrp,
      sellingPrice: p.sellingPrice,
      wholesalePrice: p.wholesalePrice ?? p.sellingPrice,
      minOrderQty: p.minOrderQty ?? 1,
      unit: p.unit,
      weight: p.weight ?? null,
      tags: p.tags ?? null,
      status: 'PUBLISHED',
      isActive: true,
      inventory: {
        create: { stock: p.stock ?? 100, reorderLevel: 10 },
      },
      images: {
        create: { url: p.imageUrl, isPrimary: true, sortOrder: 0 },
      },
      approvals: {
        create: {
          vendorId,
          status: 'APPROVED',
          adminNotes: 'Seeded local approved product',
          reviewedAt: new Date(),
        },
      },
    },
  });
  return created;
}

async function main() {
  console.log('🚀 Starting full local SQLite seed...\n');

  // ── 1. Ensure Districts & Areas exist ───────────────────────────────────────
  const erodeDistrict = await prisma.district.upsert({
    where: { code: 'ERO' },
    update: { name: 'Erode', latitude: 11.341, longitude: 77.7172, isActive: true },
    create: { name: 'Erode', code: 'ERO', latitude: 11.341, longitude: 77.7172, isActive: true },
  });

  const chennaiDistrict = await prisma.district.upsert({
    where: { code: 'CHN' },
    update: { name: 'Chennai', latitude: 13.0827, longitude: 80.2707, isActive: true },
    create: { name: 'Chennai', code: 'CHN', latitude: 13.0827, longitude: 80.2707, isActive: true },
  });

  const ensureArea = async (districtId: string, name: string, pincode: string, latitude: number, longitude: number) => {
    const existing = await prisma.area.findFirst({ where: { districtId, name } });
    if (existing) {
      return prisma.area.update({
        where: { id: existing.id },
        data: { pincode, latitude, longitude, isActive: true },
      });
    }
    return prisma.area.create({
      data: { districtId, name, pincode, latitude, longitude, isActive: true },
    });
  };

  const perunduraiArea = await ensureArea(erodeDistrict.id, 'Perundurai', '638052', 11.275, 77.585);
  const psParkArea = await ensureArea(erodeDistrict.id, 'PS Park (Periyar Park)', '638001', 11.3425, 77.7265);
  const broughRoadArea = await ensureArea(erodeDistrict.id, 'Brough Road', '638001', 11.341, 77.724);
  const tNagarArea = await ensureArea(chennaiDistrict.id, 'T. Nagar', '600017', 13.0418, 80.2337);

  console.log('✓ Districts & Areas verified (Erode, Perundurai, Chennai)');

  // ── 2. Upsert Categories & Subcategories WITH Images ────────────────────────
  const catBySlug: Record<string, string> = {};
  let subCount = 0;

  for (const cat of CATEGORY_DATA) {
    const parent = await prisma.category.upsert({
      where: { slug: cat.slug },
      update: {
        name: cat.name,
        imageUrl: cat.imageUrl,
        sortOrder: cat.sortOrder,
        isActive: true,
        parentId: null,
      },
      create: {
        name: cat.name,
        slug: cat.slug,
        imageUrl: cat.imageUrl,
        sortOrder: cat.sortOrder,
        isActive: true,
      },
    });
    catBySlug[cat.slug] = parent.id;

    let subOrder = 1;
    for (const sub of cat.children) {
      const child = await prisma.category.upsert({
        where: { slug: sub.slug },
        update: {
          name: sub.name,
          imageUrl: sub.imageUrl,
          sortOrder: subOrder++,
          isActive: true,
          parentId: parent.id,
        },
        create: {
          name: sub.name,
          slug: sub.slug,
          imageUrl: sub.imageUrl,
          sortOrder: subOrder++,
          isActive: true,
          parentId: parent.id,
        },
      });
      catBySlug[sub.slug] = child.id;
      subCount++;
    }
  }
  console.log(`✓ Seeded ${CATEGORY_DATA.length} root categories & ${subCount} subcategories with images`);

  // ── 3. Seed Rich Banners & MicroBanners (Real Photography) ──────────────────
  const bannerSeeds = [
    {
      id: 'seed-banner-1',
      districtId: null,
      title: 'Fresh Groceries & Wholesale Deals',
      imageUrl: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=1000&q=80',
      type: 'IMAGE',
      row: 1,
      linkUrl: '/(tabs)/search?q=rice',
      themeColor: '#14532d',
      themeColorEnd: '#4ade80',
      sortOrder: 1,
      isActive: true,
    },
    {
      id: 'seed-banner-r1-2',
      districtId: null,
      title: 'Direct Farm Fruits & Vegetables',
      imageUrl: 'https://images.unsplash.com/photo-1610832958506-aa56368176cf?auto=format&fit=crop&w=1000&q=80',
      type: 'IMAGE',
      row: 1,
      linkUrl: '/(tabs)/search?q=tomato',
      themeColor: '#166534',
      themeColorEnd: '#86efac',
      sortOrder: 2,
      isActive: true,
    },
    {
      id: 'seed-banner-r2-1',
      districtId: null,
      title: 'Spices, Oils & Staples',
      imageUrl: 'https://images.unsplash.com/photo-1596040033229-a9821ebd058d?auto=format&fit=crop&w=800&q=80',
      type: 'IMAGE',
      row: 2,
      linkUrl: '/(tabs)/search?q=masala',
      themeColor: '#7c2d12',
      themeColorEnd: '#fb923c',
      sortOrder: 1,
      isActive: true,
    },
    {
      id: 'seed-banner-r2-2',
      districtId: null,
      title: 'Daily Fresh Milk & Bakery',
      imageUrl: 'https://images.unsplash.com/photo-1550583724-b2692b85b150?auto=format&fit=crop&w=800&q=80',
      type: 'IMAGE',
      row: 2,
      linkUrl: '/(tabs)/search?q=milk',
      themeColor: '#1e3a8a',
      themeColorEnd: '#60a5fa',
      sortOrder: 2,
      isActive: true,
    },
    {
      id: 'seed-banner-r2-3',
      districtId: null,
      title: 'Snacks & Beverages Fiesta',
      imageUrl: 'https://images.unsplash.com/photo-1621939514649-280e2ee25f60?auto=format&fit=crop&w=800&q=80',
      type: 'IMAGE',
      row: 2,
      linkUrl: '/(tabs)/search?q=snacks',
      themeColor: '#581c87',
      themeColorEnd: '#c084fc',
      sortOrder: 3,
      isActive: true,
    },
    {
      id: 'seed-banner-r3-1',
      districtId: null,
      title: 'Verified Premium Sellers • ₹2 Lakh Guarantee',
      imageUrl: 'https://images.unsplash.com/photo-1578916171728-46686eac8d58?auto=format&fit=crop&w=1000&q=80',
      type: 'IMAGE',
      row: 3,
      linkUrl: '/(tabs)/shops',
      themeColor: '#1d4ed8',
      themeColorEnd: '#93c5fd',
      sortOrder: 1,
      isActive: true,
    },
    {
      id: 'seed-banner-r3-2',
      districtId: null,
      title: 'Bulk & MOQ Wholesale Offers',
      imageUrl: 'https://images.unsplash.com/photo-1534723452862-4c874018d66d?auto=format&fit=crop&w=1000&q=80',
      type: 'IMAGE',
      row: 3,
      linkUrl: '/(tabs)/shops',
      themeColor: '#065f46',
      themeColorEnd: '#34d399',
      sortOrder: 2,
      isActive: true,
    },
  ];

  for (const b of bannerSeeds) {
    await prisma.banner.upsert({
      where: { id: b.id },
      update: b,
      create: b,
    });
  }

  await prisma.microBanner.upsert({
    where: { id: 'seed-micro-1' },
    update: {
      districtId: null,
      title: 'Free delivery above ₹199',
      imageUrl: 'https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?auto=format&fit=crop&w=600&q=80',
      isActive: true,
    },
    create: {
      id: 'seed-micro-1',
      districtId: null,
      title: 'Free delivery above ₹199',
      imageUrl: 'https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?auto=format&fit=crop&w=600&q=80',
      sortOrder: 1,
      isActive: true,
    },
  });
  console.log(`✓ Seeded ${bannerSeeds.length} real-image banners & micro-banner`);

  // ── 4. Vendor & Customer for 9344193569 ─────────────────────────────────────
  const defaultPasswordHash = await bcrypt.hash('Vendor@123', 10);

  let customer9344 = await prisma.customer.findUnique({ where: { phone: '9344193569' } });
  if (!customer9344) {
    customer9344 = await prisma.customer.create({
      data: {
        phone: '9344193569',
        name: 'Mayuri',
        currentLatitude: 11.2859772,
        currentLongitude: 77.6009294,
        currentLocation: 'Perundurai, Erode',
      },
    });
  } else {
    customer9344 = await prisma.customer.update({
      where: { id: customer9344.id },
      data: {
        name: customer9344.name || 'Mayuri',
        currentLatitude: customer9344.currentLatitude ?? 11.2859772,
        currentLongitude: customer9344.currentLongitude ?? 77.6009294,
        currentLocation: customer9344.currentLocation ?? 'Perundurai, Erode',
      },
    });
  }

  await prisma.wallet.upsert({
    where: { customerId: customer9344.id },
    update: {},
    create: { customerId: customer9344.id, balance: 500 },
  });

  const existingAddr9344 = await prisma.address.findFirst({ where: { customerId: customer9344.id } });
  if (!existingAddr9344) {
    await prisma.address.create({
      data: {
        customerId: customer9344.id,
        label: 'Shop / Home',
        line1: 'Perundurai Main Road, Near Bus Stand',
        city: 'Erode',
        state: 'Tamil Nadu',
        pincode: '638052',
        latitude: 11.2859772,
        longitude: 77.6009294,
        isDefault: true,
      },
    });
  }

  let vendor9344 = await prisma.vendor.findFirst({
    where: { OR: [{ phone: '9344193569' }, { customerId: customer9344.id }] },
  });

  if (!vendor9344) {
    vendor9344 = await prisma.vendor.create({
      data: {
        email: 'vendor_9344193569@alltimemarket.com',
        passwordHash: defaultPasswordHash,
        shopName: 'Mayuri Maligai Kadai',
        shopCategory: 'Groceries',
        code: 'VND-9344',
        slug: 'mayuri-maligai-kadai',
        description: 'Wholesale & retail groceries, rice, oils, spices, dairy & daily essentials in Perundurai.',
        logoUrl: 'https://images.unsplash.com/photo-1534723452862-4c874018d66d?auto=format&fit=crop&w=300&q=80',
        bannerUrl: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=900&q=80',
        address: 'Perundurai Main Road, Erode',
        phone: '9344193569',
        latitude: 11.2859772,
        longitude: 77.6009294,
        areaId: perunduraiArea.id,
        districtId: erodeDistrict.id,
        customerId: customer9344.id,
        status: 'APPROVED',
        approvedAt: new Date(),
        minOrderValue: 99,
        deliveryRadius: 20,
        isOpen: true,
        operatingHours: '07:00 AM - 10:00 PM',
        rating: 4.8,
        ratingCount: 185,
      },
    });
  } else {
    vendor9344 = await prisma.vendor.update({
      where: { id: vendor9344.id },
      data: {
        shopCategory: vendor9344.shopCategory || 'Groceries',
        description: vendor9344.description || 'Wholesale & retail groceries, rice, oils, spices, dairy & daily essentials in Perundurai.',
        logoUrl: vendor9344.logoUrl || 'https://images.unsplash.com/photo-1534723452862-4c874018d66d?auto=format&fit=crop&w=300&q=80',
        bannerUrl: vendor9344.bannerUrl || 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=900&q=80',
        address: vendor9344.address === 'Testing list out' ? 'Perundurai Main Road, Erode' : vendor9344.address,
        latitude: vendor9344.latitude ?? 11.2859772,
        longitude: vendor9344.longitude ?? 77.6009294,
        areaId: perunduraiArea.id,
        districtId: erodeDistrict.id,
        status: 'APPROVED',
        isOpen: true,
        deliveryRadius: Math.max(vendor9344.deliveryRadius || 5, 20),
        rating: vendor9344.rating > 0 ? vendor9344.rating : 4.8,
        ratingCount: vendor9344.ratingCount > 0 ? vendor9344.ratingCount : 185,
        operatingHours: vendor9344.operatingHours ?? '07:00 AM - 10:00 PM',
      },
    });
  }
  console.log(`✓ Updated/verified Vendor for 9344193569: ${vendor9344.shopName} (${vendor9344.id})`);

  // ── 5. Seed Products for Vendor 9344193569 ──────────────────────────────────
  const products9344 = [
    {
      name: 'Ponni Boiled Rice (25kg Bag)',
      slug: 'ponni-boiled-rice-25kg',
      brand: 'Mayuri Choice',
      description: 'Premium aged Tamil Nadu Ponni boiled rice, ideal for homes & hotels.',
      mrp: 1650,
      sellingPrice: 1480,
      wholesalePrice: 1420,
      minOrderQty: 1,
      unit: '25kg Bag',
      weight: '25',
      tags: 'BEST_SELLER,Rice,Wholesale',
      categorySlug: 'groceries',
      subCategorySlug: 'rice-and-atta',
      imageUrl: 'https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Idhayam Gingelly Oil 1L',
      slug: 'idhayam-gingelly-oil-1l',
      brand: 'Idhayam',
      description: 'Pure cold-pressed sesame gingelly oil for authentic South Indian cooking.',
      mrp: 410,
      sellingPrice: 375,
      wholesalePrice: 355,
      minOrderQty: 2,
      unit: '1L Pouch',
      weight: '1',
      tags: 'BEST_SELLER,Oil',
      categorySlug: 'groceries',
      subCategorySlug: 'cooking-oils',
      imageUrl: 'https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Toor Dal Premium (1kg)',
      slug: 'toor-dal-premium-1kg',
      brand: 'Mayuri Staples',
      description: 'Unpolished golden toor dal rich in protein, cooks soft and fast.',
      mrp: 195,
      sellingPrice: 168,
      wholesalePrice: 158,
      minOrderQty: 2,
      unit: '1kg',
      weight: '1',
      tags: 'FEATURED,Dal',
      categorySlug: 'groceries',
      subCategorySlug: 'dals-and-pulses',
      imageUrl: 'https://images.unsplash.com/photo-1515543904379-3d7570072c62?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Sakthi Turmeric & Chilli Combo Pack',
      slug: 'sakthi-turmeric-chilli-combo',
      brand: 'Sakthi Masala',
      description: 'Erode pure turmeric powder and spicy guntur chilli powder combo.',
      mrp: 160,
      sellingPrice: 142,
      wholesalePrice: 132,
      minOrderQty: 2,
      unit: '500g Pack',
      weight: '500',
      tags: 'FEATURED,Masala',
      categorySlug: 'groceries',
      subCategorySlug: 'spices-and-masalas',
      imageUrl: 'https://images.unsplash.com/photo-1596040033229-a9821ebd058d?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Aashirvaad Whole Wheat Atta 5kg',
      slug: 'aashirvaad-whole-wheat-atta-5kg',
      brand: 'Aashirvaad',
      description: '100% MP Sharbati whole wheat atta for soft rotis.',
      mrp: 295,
      sellingPrice: 265,
      wholesalePrice: 250,
      minOrderQty: 1,
      unit: '5kg',
      weight: '5',
      tags: 'INSTANT_DELIVERY,Atta',
      categorySlug: 'groceries',
      subCategorySlug: 'rice-and-atta',
      imageUrl: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Aavin Full Cream Milk 500ml',
      slug: 'aavin-full-cream-milk-500ml',
      brand: 'Aavin',
      description: 'Fresh pasteurized full cream milk delivered daily.',
      mrp: 32,
      sellingPrice: 30,
      wholesalePrice: 28,
      minOrderQty: 2,
      unit: '500ml',
      weight: '500',
      tags: 'INSTANT_DELIVERY,Milk',
      categorySlug: 'dairy-bakery',
      subCategorySlug: 'milk-and-curd',
      imageUrl: 'https://images.unsplash.com/photo-1550583724-b2692b85b150?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Fresh Farm Tomatoes 1kg',
      slug: 'fresh-farm-tomatoes-1kg',
      brand: 'Farm Fresh',
      description: 'Handpicked ripe Nattu tomatoes directly from local Perundurai farms.',
      mrp: 50,
      sellingPrice: 38,
      wholesalePrice: 32,
      minOrderQty: 2,
      unit: '1kg',
      weight: '1',
      tags: 'NEW_ARRIVAL,Vegetables',
      categorySlug: 'fruits-veg',
      subCategorySlug: 'fresh-vegetables',
      imageUrl: 'https://images.unsplash.com/photo-1546470427-e26264be0b11?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Bru Instant Coffee Jar 200g',
      slug: 'bru-instant-coffee-200g',
      brand: 'Bru',
      description: 'Rich aromatic South Indian coffee & chicory blend.',
      mrp: 290,
      sellingPrice: 265,
      wholesalePrice: 250,
      minOrderQty: 1,
      unit: '200g Jar',
      weight: '200',
      tags: 'BEST_SELLER,Coffee',
      categorySlug: 'snacks-drinks',
      subCategorySlug: 'tea-and-coffee',
      imageUrl: 'https://images.unsplash.com/photo-1559525839-b184a4d698c7?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Cycle Pure Agarbatti Combo',
      slug: 'cycle-pure-agarbatti-combo',
      brand: 'Cycle Pure',
      description: 'Aromatic sandalwood & jasmine incense sticks for daily pooja.',
      mrp: 120,
      sellingPrice: 99,
      wholesalePrice: 88,
      minOrderQty: 3,
      unit: '3 Packs',
      weight: '300',
      tags: 'FEATURED,Pooja',
      categorySlug: 'ayurveda-pooja',
      subCategorySlug: 'pooja-essentials',
      imageUrl: 'https://images.unsplash.com/photo-1606293926075-69a00dbfde81?auto=format&fit=crop&w=500&q=80',
    },
    {
      name: 'Parachute Coconut Hair Oil 500ml',
      slug: 'parachute-coconut-oil-500ml',
      brand: 'Parachute',
      description: '100% pure edible & hair coconut oil.',
      mrp: 215,
      sellingPrice: 189,
      wholesalePrice: 175,
      minOrderQty: 1,
      unit: '500ml',
      weight: '500',
      tags: 'NEW_ARRIVAL,Beauty',
      categorySlug: 'beauty',
      subCategorySlug: 'hair-care',
      imageUrl: 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?auto=format&fit=crop&w=500&q=80',
    },
  ];

  for (const p of products9344) {
    await upsertProductWithImage(
      vendor9344.id,
      catBySlug[p.categorySlug] || catBySlug['groceries'],
      p.subCategorySlug ? catBySlug[p.subCategorySlug] ?? null : null,
      p,
    );
  }
  console.log(`✓ Seeded ${products9344.length} published products with images for 9344193569 (${vendor9344.shopName})`);

  // ── 6. Seed Additional Approved Erode & Chennai Vendors (with Blue Tick on some) ─
  const ninetyDaysLater = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

  const extraVendors = [
    {
      email: 'srimurugan.wholesale@alltimemarket.com',
      phone: '9842211001',
      shopName: 'Sri Murugan Wholesale Mart',
      shopCategory: 'Groceries',
      code: 'VND-ER01',
      slug: 'sri-murugan-wholesale-mart',
      description: 'Verified wholesale supplier for rice bags, pulses, spices & cooking oils across Erode.',
      address: '24 PS Park Road, Erode - 638001',
      areaId: psParkArea.id,
      districtId: erodeDistrict.id,
      latitude: 11.3425,
      longitude: 77.7265,
      deliveryRadius: 25,
      minOrderValue: 199,
      rating: 4.9,
      ratingCount: 412,
      isVerified: true,
      premiumExpiresAt: ninetyDaysLater,
      premiumPlanId: '3_MONTHS',
      logoUrl: VENDOR_IMAGES[1].logoUrl,
      bannerUrl: VENDOR_IMAGES[1].bannerUrl,
      products: [
        {
          name: 'Gold Winner Refined Sunflower Oil (5L Can)',
          slug: 'gold-winner-sunflower-oil-5l',
          brand: 'Gold Winner',
          description: 'Heart-healthy refined sunflower oil wholesale 5L jar.',
          mrp: 790,
          sellingPrice: 710,
          wholesalePrice: 685,
          minOrderQty: 2,
          unit: '5L Jar',
          tags: 'BEST_SELLER,Oil',
          categorySlug: 'groceries',
          subCategorySlug: 'cooking-oils',
          imageUrl: 'https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: 'India Gate Basmati Rice Classic 5kg',
          slug: 'india-gate-basmati-5kg',
          brand: 'India Gate',
          description: 'Extra long grain aged basmati rice for biryani & pulao.',
          mrp: 780,
          sellingPrice: 695,
          wholesalePrice: 660,
          minOrderQty: 2,
          unit: '5kg Bag',
          tags: 'FEATURED,Rice',
          categorySlug: 'groceries',
          subCategorySlug: 'rice-and-atta',
          imageUrl: 'https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: 'Erode Nattu Manjal (Turmeric) 1kg',
          slug: 'erode-nattu-manjal-1kg',
          brand: 'Erode Farms',
          description: 'GI-tagged Erode pure turmeric powder rich in curcumin.',
          mrp: 280,
          sellingPrice: 235,
          wholesalePrice: 215,
          minOrderQty: 3,
          unit: '1kg Pack',
          tags: 'BEST_SELLER,Masala',
          categorySlug: 'groceries',
          subCategorySlug: 'spices-and-masalas',
          imageUrl: 'https://images.unsplash.com/photo-1596040033229-a9821ebd058d?auto=format&fit=crop&w=500&q=80',
        },
      ],
    },
    {
      email: 'greenvalley.produce@alltimemarket.com',
      phone: '9842211002',
      shopName: 'Green Valley Fruits & Veg',
      shopCategory: 'Fruits & Veg',
      code: 'VND-ER02',
      slug: 'green-valley-fruits-veg',
      description: 'Farm fresh fruits, organic vegetables and leafy greens harvested daily.',
      address: '108 Perundurai Highway, Erode',
      areaId: perunduraiArea.id,
      districtId: erodeDistrict.id,
      latitude: 11.281,
      longitude: 77.596,
      deliveryRadius: 20,
      minOrderValue: 99,
      rating: 4.7,
      ratingCount: 230,
      isVerified: false,
      logoUrl: VENDOR_IMAGES[4].logoUrl,
      bannerUrl: VENDOR_IMAGES[4].bannerUrl,
      products: [
        {
          name: 'Royal Gala Shimla Apples 1kg',
          slug: 'royal-gala-shimla-apples-1kg',
          brand: 'Orchard Fresh',
          description: 'Crisp, juicy & sweet apples sourced fresh.',
          mrp: 220,
          sellingPrice: 185,
          wholesalePrice: 170,
          minOrderQty: 2,
          unit: '1kg',
          tags: 'BEST_SELLER,Fruits',
          categorySlug: 'fruits-veg',
          subCategorySlug: 'fresh-fruits',
          imageUrl: 'https://images.unsplash.com/photo-1560806887-1e4cd0b6cbd6?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: 'Fresh Red Onions 2kg Pack',
          slug: 'fresh-red-onions-2kg',
          brand: 'Farm Direct',
          description: 'Dry & firm country red onions for daily cooking.',
          mrp: 110,
          sellingPrice: 88,
          wholesalePrice: 78,
          minOrderQty: 2,
          unit: '2kg',
          tags: 'INSTANT_DELIVERY,Vegetables',
          categorySlug: 'fruits-veg',
          subCategorySlug: 'fresh-vegetables',
          imageUrl: 'https://images.unsplash.com/photo-1518977956812-cd3dbadaaf31?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: 'Fresh Poovan Bananas (1 Dozen)',
          slug: 'fresh-poovan-bananas-dozen',
          brand: 'Farm Direct',
          description: 'Naturally ripened sweet Erode Poovan bananas.',
          mrp: 75,
          sellingPrice: 60,
          wholesalePrice: 52,
          minOrderQty: 2,
          unit: '12 pcs',
          tags: 'NEW_ARRIVAL,Fruits',
          categorySlug: 'fruits-veg',
          subCategorySlug: 'fresh-fruits',
          imageUrl: 'https://images.unsplash.com/photo-1571771894821-ce9b6c11b08e?auto=format&fit=crop&w=500&q=80',
        },
      ],
    },
    {
      email: 'kaveri.dairy@alltimemarket.com',
      phone: '9842211003',
      shopName: 'Kaveri Dairy & Bakery',
      shopCategory: 'Dairy & Bakery',
      code: 'VND-ER03',
      slug: 'kaveri-dairy-bakery',
      description: 'Fresh milk, paneer, butter, artisan breads & farm eggs.',
      address: '55 Brough Road, Erode',
      areaId: broughRoadArea.id,
      districtId: erodeDistrict.id,
      latitude: 11.341,
      longitude: 77.724,
      deliveryRadius: 25,
      minOrderValue: 79,
      rating: 4.8,
      ratingCount: 310,
      isVerified: true,
      premiumExpiresAt: ninetyDaysLater,
      premiumPlanId: '1_YEAR',
      logoUrl: VENDOR_IMAGES[2].logoUrl,
      bannerUrl: VENDOR_IMAGES[2].bannerUrl,
      products: [
        {
          name: 'Milky Mist Fresh Paneer 200g',
          slug: 'milky-mist-paneer-200g',
          brand: 'Milky Mist',
          description: 'Soft, rich cow milk malai paneer block.',
          mrp: 110,
          sellingPrice: 96,
          wholesalePrice: 89,
          minOrderQty: 2,
          unit: '200g',
          tags: 'BEST_SELLER,Dairy',
          categorySlug: 'dairy-bakery',
          subCategorySlug: 'milk-and-curd',
          imageUrl: 'https://images.unsplash.com/photo-1631452180519-c014fe946cea?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: 'Brown Multigrain Sandwich Bread',
          slug: 'brown-multigrain-bread',
          brand: 'Kaveri Bakes',
          description: 'Freshly baked high-fiber multigrain loaf.',
          mrp: 55,
          sellingPrice: 48,
          wholesalePrice: 42,
          minOrderQty: 2,
          unit: '400g',
          tags: 'INSTANT_DELIVERY,Bread',
          categorySlug: 'dairy-bakery',
          subCategorySlug: 'breads-and-eggs',
          imageUrl: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: 'Farm White Eggs (Tray of 30)',
          slug: 'farm-white-eggs-30',
          brand: 'Kongu Poultry',
          description: 'Protein-rich farm fresh white eggs wholesale tray.',
          mrp: 210,
          sellingPrice: 180,
          wholesalePrice: 168,
          minOrderQty: 1,
          unit: '30 pcs Tray',
          tags: 'FEATURED,Eggs',
          categorySlug: 'dairy-bakery',
          subCategorySlug: 'breads-and-eggs',
          imageUrl: 'https://images.unsplash.com/photo-1587486913049-53fc88980cfc?auto=format&fit=crop&w=500&q=80',
        },
      ],
    },
    {
      email: 'royalsnacks@alltimemarket.com',
      phone: '9842211004',
      shopName: 'Royal Snacks & Beverages',
      shopCategory: 'Snacks & Drinks',
      code: 'VND-ER04',
      slug: 'royal-snacks-beverages',
      description: 'Wholesale biscuits, namkeen, chocolates, tea, coffee & soft drinks.',
      address: '19 Perundurai Road, Erode',
      areaId: perunduraiArea.id,
      districtId: erodeDistrict.id,
      latitude: 11.301,
      longitude: 77.645,
      deliveryRadius: 25,
      minOrderValue: 149,
      rating: 4.6,
      ratingCount: 195,
      isVerified: true,
      premiumExpiresAt: ninetyDaysLater,
      premiumPlanId: '3_MONTHS',
      logoUrl: VENDOR_IMAGES[3].logoUrl,
      bannerUrl: VENDOR_IMAGES[3].bannerUrl,
      products: [
        {
          name: 'Britannia Good Day Cashew Pack (6x100g)',
          slug: 'good-day-cashew-box',
          brand: 'Britannia',
          description: 'Rich butter cashew cookies family & retail pack.',
          mrp: 150,
          sellingPrice: 132,
          wholesalePrice: 120,
          minOrderQty: 2,
          unit: '6 Packs',
          tags: 'BEST_SELLER,Snacks',
          categorySlug: 'snacks-drinks',
          subCategorySlug: 'snacks',
          imageUrl: 'https://images.unsplash.com/photo-1558961363-fa8fdf82db35?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: '3 Roses Natural Care Tea 500g',
          slug: '3-roses-tea-500g',
          brand: 'Brooke Bond',
          description: 'Strong & refreshing Assam blend tea dust.',
          mrp: 310,
          sellingPrice: 285,
          wholesalePrice: 270,
          minOrderQty: 1,
          unit: '500g',
          tags: 'FEATURED,Tea',
          categorySlug: 'snacks-drinks',
          subCategorySlug: 'tea-and-coffee',
          imageUrl: 'https://images.unsplash.com/photo-1597481499750-3e6b22637e12?auto=format&fit=crop&w=500&q=80',
        },
      ],
    },
    {
      email: 'kongu.flowers.plates@alltimemarket.com',
      phone: '9842211005',
      shopName: 'Kongu Flowers & Eco Plates',
      shopCategory: 'Flowers',
      code: 'VND-ER05',
      slug: 'kongu-flowers-eco-plates',
      description: 'Fresh jasmine garlands, pooja flowers, areca leaf plates & 20L water cans.',
      address: 'Near Bus Stand, Perundurai',
      areaId: perunduraiArea.id,
      districtId: erodeDistrict.id,
      latitude: 11.278,
      longitude: 77.592,
      deliveryRadius: 20,
      minOrderValue: 99,
      rating: 4.9,
      ratingCount: 140,
      isVerified: false,
      logoUrl: VENDOR_IMAGES[5].logoUrl,
      bannerUrl: VENDOR_IMAGES[5].bannerUrl,
      products: [
        {
          name: 'Fresh Madurai Malli (Jasmine) String',
          slug: 'fresh-madurai-malli-string',
          brand: 'Kongu Blooms',
          description: 'Hand-tied fragrant fresh jasmine flowers for pooja & events.',
          mrp: 120,
          sellingPrice: 95,
          wholesalePrice: 80,
          minOrderQty: 2,
          unit: '2 Muzham',
          tags: 'NEW_ARRIVAL,Flowers',
          categorySlug: 'flowers',
          subCategorySlug: 'pooja-garlands',
          imageUrl: 'https://images.unsplash.com/photo-1490750967868-88aa4486c946?auto=format&fit=crop&w=500&q=80',
        },
        {
          name: 'Eco Areca Leaf Dinner Plates (25 Pcs)',
          slug: 'areca-leaf-plates-25',
          brand: 'GreenLeaf',
          description: '100% biodegradable sturdy 12-inch areca palm leaf plates.',
          mrp: 190,
          sellingPrice: 155,
          wholesalePrice: 135,
          minOrderQty: 2,
          unit: '25 Pcs Pack',
          tags: 'BEST_SELLER,Plates',
          categorySlug: 'water-plates',
          subCategorySlug: 'areca-paper-plates',
          imageUrl: 'https://images.unsplash.com/photo-1584346133934-a3afd2a33c4c?auto=format&fit=crop&w=500&q=80',
        },
      ],
    },
    {
      email: 'anandham.restaurants@alltimemarket.com',
      phone: '9842211006',
      shopName: 'Anandha Sweets & Kitchen',
      shopCategory: 'Restaurants',
      code: 'VND-ER06',
      slug: 'anandha-sweets-kitchen',
      description: 'Hot South Indian tiffin, pure ghee Mysore Pak & party catering boxes.',
      address: '72 Gandhiji Road, Erode',
      areaId: psParkArea.id,
      districtId: erodeDistrict.id,
      latitude: 11.340,
      longitude: 77.721,
      deliveryRadius: 20,
      minOrderValue: 149,
      rating: 4.8,
      ratingCount: 380,
      isVerified: true,
      premiumExpiresAt: ninetyDaysLater,
      premiumPlanId: '3_MONTHS',
      logoUrl: VENDOR_IMAGES[0].logoUrl,
      bannerUrl: VENDOR_IMAGES[0].bannerUrl,
      products: [
        {
          name: 'Pure Ghee Mysore Pak 500g Box',
          slug: 'pure-ghee-mysore-pak-500g',
          brand: 'Anandha Sweets',
          description: 'Melt-in-mouth traditional South Indian pure ghee Mysore Pak.',
          mrp: 340,
          sellingPrice: 299,
          wholesalePrice: 270,
          minOrderQty: 1,
          unit: '500g Box',
          tags: 'BEST_SELLER,Sweets',
          categorySlug: 'restaurants',
          subCategorySlug: 'sweets-savories',
          imageUrl: 'https://images.unsplash.com/photo-1601050690597-df0568f70950?auto=format&fit=crop&w=500&q=80',
        },
      ],
    },
  ];

  for (const v of extraVendors) {
    const existingVendor = await prisma.vendor.findFirst({
      where: { OR: [{ slug: v.slug }, { email: v.email }, { phone: v.phone }] },
    });

    const vendorRecord = existingVendor
      ? await prisma.vendor.update({
          where: { id: existingVendor.id },
          data: {
            shopName: v.shopName,
            shopCategory: v.shopCategory,
            description: v.description,
            address: v.address,
            areaId: v.areaId,
            districtId: v.districtId,
            latitude: v.latitude,
            longitude: v.longitude,
            deliveryRadius: v.deliveryRadius,
            minOrderValue: v.minOrderValue,
            rating: v.rating,
            ratingCount: v.ratingCount,
            isVerified: v.isVerified,
            premiumExpiresAt: v.premiumExpiresAt ?? null,
            premiumPlanId: v.premiumPlanId ?? null,
            logoUrl: v.logoUrl,
            bannerUrl: v.bannerUrl,
            status: 'APPROVED',
            isOpen: true,
            operatingHours: '07:00 AM - 10:00 PM',
          },
        })
      : await prisma.vendor.create({
          data: {
            email: v.email,
            passwordHash: defaultPasswordHash,
            shopName: v.shopName,
            shopCategory: v.shopCategory,
            code: v.code,
            slug: v.slug,
            description: v.description,
            address: v.address,
            phone: v.phone,
            areaId: v.areaId,
            districtId: v.districtId,
            latitude: v.latitude,
            longitude: v.longitude,
            deliveryRadius: v.deliveryRadius,
            minOrderValue: v.minOrderValue,
            rating: v.rating,
            ratingCount: v.ratingCount,
            isVerified: v.isVerified,
            premiumExpiresAt: v.premiumExpiresAt ?? null,
            premiumPlanId: v.premiumPlanId ?? null,
            logoUrl: v.logoUrl,
            bannerUrl: v.bannerUrl,
            status: 'APPROVED',
            approvedAt: new Date(),
            isOpen: true,
            operatingHours: '07:00 AM - 10:00 PM',
          },
        });

    for (const p of v.products) {
      await upsertProductWithImage(
        vendorRecord.id,
        catBySlug[p.categorySlug] || catBySlug['groceries'],
        p.subCategorySlug ? catBySlug[p.subCategorySlug] ?? null : null,
        p,
      );
    }
  }
  console.log(`✓ Seeded/updated ${extraVendors.length} Erode/Perundurai vendors & their products`);

  // ── 7. Backfill ALL existing Vendors without logos/banners ──────────────────
  const allVendors = await prisma.vendor.findMany();
  let vendorUpdated = 0;
  for (let i = 0; i < allVendors.length; i++) {
    const v = allVendors[i];
    const imgSet = VENDOR_IMAGES[i % VENDOR_IMAGES.length];
    const updates: any = {};
    if (!v.logoUrl) updates.logoUrl = imgSet.logoUrl;
    if (!v.bannerUrl) updates.bannerUrl = imgSet.bannerUrl;
    if (!v.shopCategory) updates.shopCategory = 'Groceries';
    if (!v.operatingHours) updates.operatingHours = '08:00 AM - 09:30 PM';
    if (v.rating === 0) updates.rating = 4.6;
    if (v.ratingCount === 0) updates.ratingCount = 85;
    if (v.slug === 'fresh-mart') {
      updates.isVerified = true;
      updates.premiumExpiresAt = ninetyDaysLater;
      updates.premiumPlanId = '3_MONTHS';
      updates.deliveryRadius = 15;
    }
    if (Object.keys(updates).length > 0) {
      await prisma.vendor.update({ where: { id: v.id }, data: updates });
      vendorUpdated++;
    }
  }
  console.log(`✓ Backfilled images & metadata for ${vendorUpdated} existing vendors`);

  // ── 8. Backfill ALL existing Products that have NO ProductImage ─────────────
  const productsWithoutImg = await prisma.product.findMany({
    include: { images: true, inventory: true },
  });
  let imgBackfilled = 0;
  for (const prod of productsWithoutImg) {
    if (prod.images.length === 0) {
      const lowerName = prod.name.toLowerCase();
      const matched = PRODUCT_IMAGE_KEYWORDS.find((k) => lowerName.includes(k.keyword));
      const url = matched?.url || 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=500&q=80';
      await prisma.productImage.create({
        data: { productId: prod.id, url, isPrimary: true, sortOrder: 0 },
      });
      imgBackfilled++;
    }
    if (!prod.inventory) {
      await prisma.inventory.create({
        data: { productId: prod.id, stock: 50, reorderLevel: 10 },
      });
    }
  }
  console.log(`✓ Backfilled images for ${imgBackfilled} existing products`);

  // ── 9. Ensure Premium & Home Layout AppSettings exist ───────────────────────
  await prisma.appSetting.upsert({
    where: { key: 'premiumSeller' },
    update: {},
    create: {
      key: 'premiumSeller',
      value: {
        upiId: 'alltimemarket@upi',
        merchantName: 'All Time Market',
        qrCodeUrl: '',
        price: 499,
        originalPrice: 999,
        durationDays: 30,
        guaranteeAmount: '2,00,000',
        guaranteeText: '₹2,00,000 Buyer Guarantee',
        offerText: 'Special Launch Offer 50% OFF',
        benefits: [
          'Official Blue Tick Badge on store & products',
          '₹2,00,000 Transaction & Quality Guarantee badge for buyers',
          'Higher ranking in buyer search results',
          'Verified Supplier trust badge',
          'Priority customer support',
          'Featured seller placement',
        ],
        plans: [
          { id: '1_MONTH', name: '1 Month', price: 499, originalPrice: 999, durationDays: 30, popular: false },
          { id: '3_MONTHS', name: '3 Months', price: 1299, originalPrice: 2999, durationDays: 90, popular: true },
          { id: '1_YEAR', name: '1 Year', price: 3999, originalPrice: 9999, durationDays: 365, popular: false },
        ],
      },
    },
  });

  // ── Final Summary ───────────────────────────────────────────────────────────
  const totals = {
    districts: await prisma.district.count(),
    areas: await prisma.area.count(),
    categories: await prisma.category.count(),
    vendors: await prisma.vendor.count(),
    verifiedVendors: await prisma.vendor.count({ where: { isVerified: true } }),
    products: await prisma.product.count(),
    productImages: await prisma.productImage.count(),
    banners: await prisma.banner.count(),
  };

  console.log('\n🎉 Local SQLite DB Seed Complete!');
  console.log(JSON.stringify(totals, null, 2));
}

main()
  .catch((e) => {
    console.error('❌ Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

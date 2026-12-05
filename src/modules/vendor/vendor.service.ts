import { prisma } from '../../lib/prisma.js';
import { cacheDel, cacheDelPattern, cacheGet, cacheSet } from '../../lib/redis.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { notifyOrderStatusChanged, sendNotification } from '../notification/notification.service.js';
import { getSettlementConfig } from '../admin/settings/settings.service.js';

const isPg = process.env.DATABASE_URL?.startsWith('postgres');
const modeObj: any = isPg ? { mode: 'insensitive' } : {};

// ─── Profile ─────────────────────────────────────────────────────────────────

import type { ProductInput, OfferInput, VendorProfileUpdate } from './vendor.schemas.js';

export async function getVendorProfile(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    include: { area: { include: { district: true } } },
  });
  if (!vendor) throw new NotFoundError('Vendor not found');
  if (vendor.isVerified && vendor.premiumExpiresAt && new Date() > new Date(vendor.premiumExpiresAt)) {
    await prisma.vendor.update({ where: { id: vendorId }, data: { isVerified: false } });
    vendor.isVerified = false;
  }
  return vendor;
}

export async function updateVendorProfile(vendorId: string, data: VendorProfileUpdate) {
  const allowed = ['shopName', 'description', 'logoUrl', 'bannerUrl', 'address', 'latitude', 'longitude', 'phone', 'districtId', 'areaId', 'minOrderValue', 'deliveryRadius', 'isOpen', 'operatingHours'];
  const filtered = Object.fromEntries(Object.entries(data).filter(([k]) => allowed.includes(k)));
  const updated = await prisma.vendor.update({ where: { id: vendorId }, data: filtered });
  await invalidateVendorCache(vendorId);
  return updated;
}


export async function getVendorDashboard(vendorId: string) {
  const dashCacheKey = `vendor:dash:${vendorId}`;
  const cachedDash = await cacheGet<any>(dashCacheKey);
  if (cachedDash) return cachedDash;

  const now = new Date();

  const todayStart = new Date(now); todayStart.setHours(0, 0, 0, 0);
  const weekStart = new Date(now); weekStart.setDate(now.getDate() - 7);
  const monthStart = new Date(now); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);

  const [
    todaySalesAgg, weeklySalesAgg, monthlySalesAgg, totalRevenueAgg,
    ordersByStatus,
    productCounts, lowStockItems, outOfStockItems,
    recentOrders, bestSellers,
    vendor, notifCount,
    pendingApprovals, rejectedApprovals,
  ] = await Promise.all([
    prisma.order.aggregate({ where: { vendorId, createdAt: { gte: todayStart }, status: { not: 'CANCELLED' } }, _sum: { grandTotal: true }, _count: true }),
    prisma.order.aggregate({ where: { vendorId, createdAt: { gte: weekStart }, status: { not: 'CANCELLED' } }, _sum: { grandTotal: true }, _count: true }),
    prisma.order.aggregate({ where: { vendorId, createdAt: { gte: monthStart }, status: { not: 'CANCELLED' } }, _sum: { grandTotal: true }, _count: true }),
    prisma.order.aggregate({ where: { vendorId, status: { not: 'CANCELLED' } }, _sum: { grandTotal: true } }),

    prisma.order.groupBy({ by: ['status'], where: { vendorId }, _count: true }),

    prisma.product.groupBy({ by: ['status'], where: { vendorId }, _count: true }),

    prisma.inventory.findMany({
      where: { product: { vendorId }, stock: { gt: 0, lte: 10 } },
      include: { product: { select: { id: true, name: true } } },
      take: 10,
    }),

    prisma.inventory.findMany({
      where: { product: { vendorId }, stock: { lte: 0 } },
      include: { product: { select: { id: true, name: true } } },
      take: 10,
    }),

    prisma.order.findMany({
      where: { vendorId },
      take: 10,
      orderBy: { createdAt: 'desc' },
      include: {
        items: { include: { product: { select: { name: true } } } },
        customer: { select: { id: true, name: true, phone: true } },
        payment: { select: { id: true, status: true, method: true, amount: true, razorpayPayId: true } },
      },
    }),

    prisma.orderItem.groupBy({
      by: ['productId'],
      where: { order: { vendorId, status: { not: 'CANCELLED' } } },
      _sum: { quantity: true, total: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: 5,
    }),

    // Vendor details (rating, ratingCount)
    prisma.vendor.findUnique({ where: { id: vendorId }, select: { rating: true, ratingCount: true } }),

    // Unread notification count
    prisma.notification.count({ where: { vendorId, isRead: false } }),

    // Product approvals
    prisma.productApproval.count({ where: { vendorId, status: 'PENDING' } }),
    prisma.productApproval.count({ where: { vendorId, status: 'REJECTED' } }),
  ]);

  // Resolve best sellers product names
  const bestSellerProductIds = bestSellers.map((b) => b.productId);
  const bestSellerProducts = bestSellerProductIds.length > 0
    ? await prisma.product.findMany({
        where: { id: { in: bestSellerProductIds } },
        select: {
          id: true,
          name: true,
          images: { where: { isPrimary: true }, take: 1, select: { url: true } },
        },
      })
    : [];
  const productMap = Object.fromEntries(bestSellerProducts.map((p) => [p.id, p]));

  // Unique customers
  const uniqueCustomers = await prisma.order.findMany({
    where: { vendorId },
    select: { customerId: true },
    distinct: ['customerId'],
  });

  const statusMap = Object.fromEntries(ordersByStatus.map((s) => [s.status, s._count]));
  const productStatusMap = Object.fromEntries(productCounts.map((p) => [p.status, p._count]));

  const dashboardData = {
    sales: {
      today: Number(todaySalesAgg._sum.grandTotal ?? 0),
      todayOrders: todaySalesAgg._count,
      weekly: Number(weeklySalesAgg._sum.grandTotal ?? 0),
      weeklyOrders: weeklySalesAgg._count,
      monthly: Number(monthlySalesAgg._sum.grandTotal ?? 0),
      monthlyOrders: monthlySalesAgg._count,
      totalRevenue: Number(totalRevenueAgg._sum.grandTotal ?? 0),
    },
    orders: {
      pending: statusMap['PLACED'] ?? 0,
      accepted: statusMap['CONFIRMED'] ?? 0,
      packed: statusMap['PACKED'] ?? 0,
      outForDelivery: statusMap['OUT_FOR_DELIVERY'] ?? 0,
      delivered: statusMap['DELIVERED'] ?? 0,
      cancelled: statusMap['CANCELLED'] ?? 0,
      returned: statusMap['RETURNED'] ?? 0,
    },
    products: {
      active: productStatusMap['PUBLISHED'] ?? 0,
      draft: productStatusMap['DRAFT'] ?? 0,
      pendingApproval: pendingApprovals,
      rejected: rejectedApprovals,
      lowStock: lowStockItems.length,
      outOfStock: outOfStockItems.length,
    },
    customers: { total: uniqueCustomers.length },
    rating: { average: vendor?.rating ?? 0, count: vendor?.ratingCount ?? 0 },
    notifications: { unread: notifCount },
    recentOrders,
    bestSellers: bestSellers.map((b) => ({
      productId: b.productId,
      product: productMap[b.productId],
      totalSold: b._sum.quantity ?? 0,
      totalRevenue: Number(b._sum.total ?? 0),
    })),
    lowStockItems,
    outOfStockItems,
  };
  await cacheSet(dashCacheKey, dashboardData, 30);
  return dashboardData;
}

// ─── Products ─────────────────────────────────────────────────────────────────

export async function listVendorProducts(vendorId: string, page = 1, limit = 20, status?: string, search?: string) {
  const skip = (page - 1) * limit;
  const where = {
    vendorId,
    ...(status ? { status } : {}),
    ...(search ? { name: { contains: search, ...modeObj } } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.product.findMany({
      where,
      skip,
      take: limit,
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        inventory: true,
        category: { select: { id: true, name: true } },
        approvals: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
      orderBy: { updatedAt: 'desc' },
    }),
    prisma.product.count({ where }),
  ]);
  return { items, total, page, limit };
}

export async function createProduct(vendorId: string, data: ProductInput) {
  const { categoryId, subCategoryId, name, description, brand, mrp, sellingPrice, wholesalePrice, unit, weight, tags, stock, images, minOrderQty, moq, orderMode } = data;
  if (!images || images.length === 0) {
    throw new ValidationError('At least one product photo is required');
  }
  const category = await prisma.category.findUnique({ where: { id: categoryId } });
  if (!category) throw new ValidationError('Category not found — vendors cannot create categories');
  if (subCategoryId) {
    const sub = await prisma.category.findFirst({ where: { id: subCategoryId, parentId: categoryId } });
    if (!sub) throw new ValidationError('Invalid subcategory');
  }

  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { code: true } });
  const vendorPrefix = vendor?.code ? vendor.code.split('-')[1] || 'VND' : 'VND';
  const sku = `ATM-${vendorPrefix}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
  const resolvedMoq = minOrderQty ?? moq ?? 1;

  const product = await prisma.product.create({
    data: {
      vendorId, categoryId, 
      subCategoryId: subCategoryId || null, 
      name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, ''), sku,
      description: description || null, 
      brand: brand || null,
      mrp, sellingPrice,
      wholesalePrice: wholesalePrice != null ? wholesalePrice : sellingPrice,
      unit, 
      minOrderQty: resolvedMoq,
      orderMode: orderMode || 'DIRECT',
      weight: weight || null,
      status: 'PENDING_REVIEW',
      tags: Array.isArray(tags) ? tags.join(',') : (typeof tags === 'string' ? tags : null),
      inventory: { create: { stock: stock ?? 0 } },
      images: {
        create: images.map((img, i) => ({
          url: img.url,
          isPrimary: img.isPrimary ?? (i === 0),
          sortOrder: i
        }))
      },
      approvals: {
        create: {
          vendorId,
          status: 'PENDING',
        }
      }
    },
    include: { inventory: true, category: true, images: true, approvals: true },
  });
  await invalidateVendorCache(vendorId);
  return product;
}

export async function updateProduct(vendorId: string, productId: string, data: Partial<ProductInput>) {
  const product = await prisma.product.findFirst({ where: { id: productId, vendorId } });
  if (!product) throw new NotFoundError('Product not found');
  if (data.categoryId && data.categoryId !== product.categoryId) {
    const cat = await prisma.category.findUnique({ where: { id: data.categoryId as string } });
    if (!cat) throw new ValidationError('Category not found');
  }

  // Allow stock update inline
  const { stock, images, ...productData } = data as any;

  if (images !== undefined) {
    if (!Array.isArray(images) || images.length === 0) {
      throw new ValidationError('At least one product photo is required');
    }
  }

  if (productData.moq !== undefined && productData.minOrderQty === undefined) {
    productData.minOrderQty = productData.moq;
  }
  delete productData.moq;
  if (productData.minOrderQty !== undefined) {
    productData.minOrderQty = Math.max(1, parseInt(productData.minOrderQty, 10) || 1);
  }
  if (productData.wholesalePrice !== undefined && productData.wholesalePrice !== null) {
    productData.wholesalePrice = Number(productData.wholesalePrice);
  }

  // Strip protected fields and relations
  const protectedFields = ['id', 'vendorId', 'createdAt', 'updatedAt', 'status', 'images', 'stock', 'sku'];
  protectedFields.forEach((f) => delete productData[f]);

  if (productData.subCategoryId === '') productData.subCategoryId = null;
  if (productData.description === '') productData.description = null;
  if (productData.brand === '') productData.brand = null;
  if (productData.weight === '') productData.weight = null;

  const updated = await prisma.product.update({
    where: { id: productId },
    data: { ...productData, status: 'PENDING_REVIEW' }, // editing automatically submits for approval
    include: { inventory: true, images: true },
  });

  if (stock !== undefined) {
    await prisma.inventory.upsert({
      where: { productId },
      create: { productId, stock: Number(stock) },
      update: { stock: Number(stock) },
    });
  }

  if (images && Array.isArray(images)) {
    await prisma.productImage.deleteMany({ where: { productId } });
    if (images.length > 0) {
      await prisma.productImage.createMany({
        data: images.map((img: any, i) => ({
          productId,
          url: img.url,
          isPrimary: img.isPrimary,
          sortOrder: i,
        })),
      });
    }
  }

  // Ensure approval request exists and is PENDING
  const existingApproval = await prisma.productApproval.findFirst({
    where: { productId },
  });
  if (existingApproval) {
    await prisma.productApproval.update({
      where: { id: existingApproval.id },
      data: { status: 'PENDING', rejectionReason: null, adminNotes: null, reviewedAt: null, reviewedBy: null },
    });
  } else {
    await prisma.productApproval.create({
      data: { productId, vendorId, status: 'PENDING' },
    });
  }

  await invalidateVendorCache(vendorId);
  return updated;
}

export async function submitProductForApproval(vendorId: string, productId: string) {
  const product = await prisma.product.findFirst({ where: { id: productId, vendorId } });
  if (!product) throw new NotFoundError('Product not found');
  if (!product.name || !product.categoryId || !product.mrp || !product.sellingPrice || !product.unit) {
    throw new ValidationError('Product is missing required fields (name, category, price, unit)');
  }

  return prisma.$transaction(async (tx) => {
    // Update product status to PENDING_REVIEW
    await tx.product.update({ where: { id: productId }, data: { status: 'PENDING_REVIEW' } });

    // Find any existing approval request to prevent duplicate rows in admin
    const existing = await tx.productApproval.findFirst({
      where: { productId },
    });

    if (existing) {
      return tx.productApproval.update({
        where: { id: existing.id },
        data: { status: 'PENDING', rejectionReason: null, adminNotes: null, reviewedAt: null, reviewedBy: null },
      });
    }

    return tx.productApproval.create({
      data: { productId, vendorId, status: 'PENDING' },
    });
  });
}

export async function publishProduct(vendorId: string, productId: string, status: string) {
  const product = await prisma.product.findFirst({ where: { id: productId, vendorId } });
  if (!product) throw new NotFoundError('Product not found');

  if (status === 'PUBLISHED') {
    const approval = await prisma.productApproval.findFirst({
      where: { productId, status: 'APPROVED' },
    });
    if (!approval) throw new ValidationError('Product must be approved by admin before publishing');
  }

  const updated = await prisma.product.update({ where: { id: productId }, data: { status } });
  await invalidateVendorCache(vendorId);
  return updated;
}

export async function deleteProduct(vendorId: string, productId: string) {
  const product = await prisma.product.findFirst({ where: { id: productId, vendorId } });
  if (!product) throw new NotFoundError('Product not found');
  try {
    await prisma.product.delete({ where: { id: productId } });
  } catch (e: any) {
    await prisma.product.update({
      where: { id: productId },
      data: { isActive: false, status: 'REJECTED' }
    });
  }
  await invalidateVendorCache(vendorId);
}

export async function adminUpdateProduct(productId: string, data: Partial<ProductInput>) {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw new NotFoundError('Product not found');
  if (data.categoryId && data.categoryId !== product.categoryId) {
    const cat = await prisma.category.findUnique({ where: { id: data.categoryId } });
    if (!cat) throw new ValidationError('Category not found');
  }

  const { stock, images, ...productData } = data as any;
  if (productData.moq !== undefined && productData.minOrderQty === undefined) {
    productData.minOrderQty = productData.moq;
  }
  delete productData.moq;
  if (productData.minOrderQty !== undefined) {
    productData.minOrderQty = Math.max(1, parseInt(productData.minOrderQty, 10) || 1);
  }
  if (productData.wholesalePrice !== undefined && productData.wholesalePrice !== null) {
    productData.wholesalePrice = Number(productData.wholesalePrice);
  }
  const protectedFields = ['id', 'vendorId', 'createdAt', 'updatedAt', 'images', 'stock'];
  protectedFields.forEach((f) => delete (productData as any)[f]);

  if (productData.subCategoryId === '') productData.subCategoryId = null;
  if (productData.description === '') productData.description = null;
  if (productData.brand === '') productData.brand = null;
  if (productData.weight === '') productData.weight = null;

  const updated = await prisma.product.update({
    where: { id: productId },
    data: { ...productData }, // Admin edits do not change the status back to DRAFT
    include: { inventory: true, images: true },
  });

  if (stock !== undefined) {
    await prisma.inventory.upsert({
      where: { productId },
      create: { productId, stock: Number(stock) },
      update: { stock: Number(stock) },
    });
  }

  await invalidateVendorCache(product.vendorId);
  return updated;
}

export async function adminDeleteProduct(productId: string) {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw new NotFoundError('Product not found');
  try {
    await prisma.product.delete({ where: { id: productId } });
  } catch (e: any) {
    await prisma.product.update({
      where: { id: productId },
      data: { isActive: false, status: 'REJECTED' }
    });
  }
  await invalidateVendorCache(product.vendorId);
}

// ─── Inventory ────────────────────────────────────────────────────────────────

export async function updateInventory(vendorId: string, productId: string, stock: number) {
  const product = await prisma.product.findFirst({ where: { id: productId, vendorId } });
  if (!product) throw new NotFoundError('Product not found');
  const updated = await prisma.inventory.upsert({
    where: { productId },
    create: { productId, stock },
    update: { stock },
  });
  await invalidateVendorCache(vendorId);
  return updated;
}

export async function listInventory(vendorId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    prisma.inventory.findMany({
      where: { product: { vendorId } },
      skip,
      take: limit,
      include: { product: { select: { id: true, name: true, status: true, sellingPrice: true } } },
      orderBy: { stock: 'asc' },
    }),
    prisma.inventory.count({ where: { product: { vendorId } } }),
  ]);
  return { items, total, page, limit };
}

// ─── Orders ──────────────────────────────────────────────────────────────────

export async function listVendorOrders(vendorId: string, status?: string, page = 1, limit = 20, search?: string) {
  const skip = (page - 1) * limit;
  const where: any = { vendorId };
  if (status) where.status = status;
  if (search) {
    where.OR = [
      { orderNumber: { contains: search } },
      { customer: { name: { contains: search, ...modeObj } } },
    ];
  }
  const [items, total] = await Promise.all([
    prisma.order.findMany({
      where,
      skip,
      take: limit,
      include: {
        items: { include: { product: { select: { name: true, images: { where: { isPrimary: true }, take: 1 } } } } },
        customer: { select: { id: true, name: true, phone: true } },
        address: true,
        payment: { select: { id: true, status: true, method: true, amount: true, razorpayPayId: true, reference: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.order.count({ where }),
  ]);
  return { items, total, page, limit };
}

export async function updateOrderStatus(vendorId: string, orderId: string, status: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, vendorId } });
  if (!order) throw new NotFoundError('Order not found');

  const validTransitions: Record<string, string[]> = {
    PLACED: ['CONFIRMED', 'CANCELLED'],
    CONFIRMED: ['PACKED', 'CANCELLED'],
    PACKED: ['OUT_FOR_DELIVERY', 'CANCELLED'],
    OUT_FOR_DELIVERY: ['DELIVERED', 'RETURNED'],
    DELIVERED: ['RETURNED'],
    CANCELLED: [],
    RETURNED: [],
  };
  if (!validTransitions[order.status]?.includes(status)) {
    throw new ValidationError(`Cannot transition from ${order.status} to ${status}`);
  }

  if (status === 'CANCELLED' || status === 'RETURNED') {
    const res = await prisma.$transaction(async (tx) => {
      const fullOrder = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
      if (fullOrder) {
        for (const item of fullOrder.items) {
          await tx.inventory.updateMany({
            where: { productId: item.productId },
            data: { stock: { increment: item.quantity } },
          });
        }
      }
      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          status: status as any,
          ...(status === 'CANCELLED' ? { cancelledAt: new Date() } : {}),
        },
      });
      if (order.paymentId) {
        const remainingActive = await tx.order.count({
          where: { paymentId: order.paymentId, status: { notIn: ['CANCELLED', 'RETURNED'] } },
        });
        if (remainingActive === 0) {
          await tx.payment.updateMany({
            where: { id: order.paymentId, status: 'PENDING' },
            data: { status: 'CANCELLED' },
          });
        }
      }
      return updated;
    });
    notifyOrderStatusChanged(res, status).catch((e) => console.error('[Notification Error]:', e));
    return res;
  }

  const updatedOrder = await prisma.$transaction(async (tx) => {
    const updated = await tx.order.update({
      where: { id: orderId },
      data: {
        status: status as 'PLACED' | 'CONFIRMED' | 'PACKED' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED' | 'RETURNED',
        ...(status === 'DELIVERED' ? { deliveredAt: new Date() } : {}),
      },
    });

    // When a COD/COD_WALLET order is delivered, mark Payment PAID once all sibling active orders are delivered
    if (status === 'DELIVERED' && order.paymentId) {
      const undeliveredSiblings = await tx.order.count({
        where: {
          paymentId: order.paymentId,
          status: { notIn: ['DELIVERED', 'CANCELLED', 'RETURNED'] },
        },
      });
      if (undeliveredSiblings === 0) {
        await tx.payment.updateMany({
          where: { id: order.paymentId, status: 'PENDING' },
          data: { status: 'PAID' },
        });
      }
    }

    return updated;
  });

  notifyOrderStatusChanged(updatedOrder, status).catch((e) => console.error('[Notification Error]:', e));
  await cacheDel(`vendor:dash:${vendorId}`);
  if (status === 'DELIVERED') {
    const { onCustomerOrderDeliveredForVendorInvite } = await import('../referral/referral.service.js');
    onCustomerOrderDeliveredForVendorInvite(updatedOrder.id).catch((e) =>
      console.error('[VendorInviteRewardError]:', e),
    );
  }
  return updatedOrder;
}

// ─── Customers ────────────────────────────────────────────────────────────────

export async function listVendorCustomers(vendorId: string, page = 1, limit = 20, search?: string) {
  const skip = (page - 1) * limit;

  // Get unique customers with aggregates
  const customerStats = await prisma.order.groupBy({
    by: ['customerId'],
    where: {
      vendorId,
      status: { not: 'CANCELLED' },
      ...(search ? { customer: { name: { contains: search } } } : {}),
    },
    _sum: { grandTotal: true },
    _count: true,
    orderBy: { _sum: { grandTotal: 'desc' } },
    take: limit,
    skip,
  });

  const total = await prisma.order.findMany({
    where: { vendorId, status: { not: 'CANCELLED' } },
    select: { customerId: true },
    distinct: ['customerId'],
  }).then((r) => r.length);

  const customerIds = customerStats.map((c) => c.customerId);
  const customers = await prisma.customer.findMany({
    where: { id: { in: customerIds } },
    select: { id: true, name: true, phone: true, email: true, createdAt: true },
  });
  const customerMap = Object.fromEntries(customers.map((c) => [c.id, c]));

  const items = customerStats.map((s) => ({
    customer: customerMap[s.customerId],
    orderCount: s._count,
    lifetimeValue: Number(s._sum?.grandTotal ?? 0),
  }));

  return { items, total, page, limit };
}

// ─── Finance ──────────────────────────────────────────────────────────────────

export async function getVendorFinance(vendorId: string) {
  const [totalRevenue, monthlyRevenue, orders, unsettledDelivered, vendorWallet, settlements, settlementCfg] = await Promise.all([
    prisma.order.aggregate({
      where: { vendorId, status: 'DELIVERED' },
      _sum: { grandTotal: true },
    }),
    prisma.order.aggregate({
      where: { vendorId, status: 'DELIVERED', deliveredAt: { gte: new Date(new Date().setDate(1)) } },
      _sum: { grandTotal: true },
    }),
    prisma.order.findMany({
      where: { vendorId, status: 'DELIVERED' },
      select: {
        orderNumber: true,
        grandTotal: true,
        deliveredAt: true,
        createdAt: true,
        payment: { select: { method: true, status: true, razorpayPayId: true } },
      },
      orderBy: { deliveredAt: 'desc' },
      take: 50,
    }),
    prisma.order.findMany({
      where: { vendorId, status: 'DELIVERED', settlementId: null },
      select: { id: true, grandTotal: true },
    }),
    prisma.vendorWallet.findUnique({
      where: { vendorId },
      select: { balance: true, totalEarned: true },
    }),
    prisma.vendorSettlement.findMany({
      where: { vendorId },
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
    getSettlementConfig(),
  ]);

  const commissionRate = settlementCfg.commissionPct / 100;
  const gstOnCommissionRate = settlementCfg.gstPct / 100;
  const total = Number(totalRevenue._sum.grandTotal ?? 0);
  const monthly = Number(monthlyRevenue._sum.grandTotal ?? 0);
  const commission = total * commissionRate;
  const netRevenue = total - commission;

  const claimableGross = unsettledDelivered.reduce((s, o) => s + Number(o.grandTotal), 0);
  const claimableCommission = claimableGross * commissionRate;
  const claimableGst = claimableCommission * gstOnCommissionRate;
  const claimableNet = Math.max(0, claimableGross - claimableCommission - claimableGst);
  const pendingClaimAmount = settlements
    .filter((s) => s.status === 'PENDING')
    .reduce((sum, s) => sum + Number(s.netAmount), 0);

  const onlineCollected = orders
    .filter((o) => ['RAZORPAY', 'RAZORPAY_WALLET', 'WALLET'].includes(o.payment?.method ?? ''))
    .reduce((sum, o) => sum + Number(o.grandTotal), 0);
  const codCollected = orders
    .filter((o) => ['COD', 'COD_WALLET'].includes(o.payment?.method ?? ''))
    .reduce((sum, o) => sum + Number(o.grandTotal), 0);

  return {
    summary: {
      totalRevenue: total,
      monthlyRevenue: monthly,
      commission,
      commissionPct: settlementCfg.commissionPct,
      gstPct: settlementCfg.gstPct,
      netRevenue,
      onlineCollected,
      codCollected,
      pendingPayout: claimableNet,
      walletBalance: Number(vendorWallet?.balance ?? 0),
      totalSettledPaid: Number(vendorWallet?.totalEarned ?? 0),
      claimableGross,
      claimableNet,
      claimableOrdersCount: unsettledDelivered.length,
      pendingClaimAmount,
    },
    settlements: settlements.map((s) => ({
      id: s.id,
      settlementNo: s.settlementNo,
      totalOrders: s.totalOrders,
      grossAmount: Number(s.grossAmount),
      commissionAmount: Number(s.commissionAmount),
      gstAmount: Number(s.gstAmount),
      netAmount: Number(s.netAmount),
      status: s.status,
      bankReference: s.bankReference,
      rejectionReason: s.rejectionReason,
      createdAt: s.createdAt,
      paidAt: s.paidAt,
    })),
    transactions: orders.map((o) => ({
      reference: o.orderNumber,
      amount: Number(o.grandTotal),
      commission: Number(o.grandTotal) * commissionRate,
      net: Number(o.grandTotal) * (1 - commissionRate),
      paymentMethod: o.payment?.method ?? null,
      paymentStatus: o.payment?.status ?? null,
      date: o.deliveredAt ?? o.createdAt,
    })),
  };
}

export async function claimVendorPayout(vendorId: string) {
  const existingPending = await prisma.vendorSettlement.findFirst({
    where: { vendorId, status: 'PENDING' },
    select: { settlementNo: true, netAmount: true },
  });
  if (existingPending) {
    throw new ValidationError(
      `Settlement #${existingPending.settlementNo} (₹${Number(existingPending.netAmount).toFixed(0)}) is already pending admin verification.`,
    );
  }

  const { generateVendorSettlement } = await import('../settlement/settlement.service.js');
  const settlement = await generateVendorSettlement(vendorId, new Date(0), new Date());

  const { createAuditLog } = await import('../audit/audit.service.js');
  createAuditLog({
    actorType: 'VENDOR',
    actorId: vendorId,
    action: 'VENDOR_PAYOUT_CLAIMED',
    entityType: 'SETTLEMENT',
    entityId: settlement.id,
    details: {
      settlementNo: settlement.settlementNo,
      totalOrders: settlement.totalOrders,
      grossAmount: Number(settlement.grossAmount),
      netAmount: Number(settlement.netAmount),
    },
  }).catch(() => {});

  return {
    ...settlement,
    grossAmount: Number(settlement.grossAmount),
    commissionAmount: Number(settlement.commissionAmount),
    gstAmount: Number(settlement.gstAmount),
    netAmount: Number(settlement.netAmount),
  };
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function listVendorNotifications(vendorId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    prisma.notification.findMany({
      where: { vendorId },
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.notification.count({ where: { vendorId } }),
  ]);
  return { items, total, page, limit };
}

export async function markNotificationRead(vendorId: string, notifId: string) {
  const notif = await prisma.notification.findFirst({ where: { id: notifId, vendorId } });
  if (!notif) throw new NotFoundError('Notification not found');
  return prisma.notification.update({ where: { id: notifId }, data: { isRead: true } });
}

export async function markAllNotificationsRead(vendorId: string) {
  return prisma.notification.updateMany({ where: { vendorId, isRead: false }, data: { isRead: true } });
}

// ─── Offers ───────────────────────────────────────────────────────────────────

export async function listVendorOffers(vendorId: string) {
  return prisma.offer.findMany({ where: { vendorId }, orderBy: { createdAt: 'desc' } });
}

export async function createVendorOffer(vendorId: string, data: OfferInput) {
  const { title, description, discountPct, discountAmt, minOrder, startsAt, endsAt } = data;
  return prisma.offer.create({
    data: {
      title,
      description,
      discountPct: discountPct ? Number(discountPct) : null,
      discountAmt: discountAmt ? Number(discountAmt) : null,
      minOrder: minOrder ? Number(minOrder) : null,
      startsAt: startsAt ? new Date(startsAt) : null,
      endsAt: endsAt ? new Date(endsAt) : null,
      scope: 'VENDOR',
      vendorId,
      isActive: false, // only active after admin approval
      approvalStatus: 'PENDING',
    },
  });
}

export async function updateVendorOffer(vendorId: string, offerId: string, data: Partial<OfferInput>) {
  const offer = await prisma.offer.findUnique({ where: { id: offerId, vendorId } });
  if (!offer) throw new NotFoundError('Offer not found');
  return prisma.offer.update({ where: { id: offerId }, data: data as any });
}

export async function deleteVendorOffer(vendorId: string, offerId: string) {
  const offer = await prisma.offer.findFirst({ where: { id: offerId, vendorId } });
  if (!offer) throw new NotFoundError('Offer not found');
  return prisma.offer.delete({ where: { id: offerId } });
}

// ─── Admin: Product Approval ─────────────────────────────────────────────────

export async function listProductApprovals(status?: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const where = status ? { status } : {};
  const [items, total] = await Promise.all([
    prisma.productApproval.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        product: {
          include: {
            images: true,
            category: { select: { id: true, name: true } },
            inventory: true,
            vendor: { select: { id: true, shopName: true, email: true, phone: true, status: true, rating: true, code: true, logoUrl: true } },
          },
        },
      },
    }),
    prisma.productApproval.count({ where }),
  ]);
  return { items, total, page, limit };
}

export async function approveProductApproval(approvalId: string, adminId: string) {
  const approval = await prisma.productApproval.findUnique({ where: { id: approvalId } });
  if (!approval) throw new NotFoundError('Approval request not found');
  if (approval.status !== 'PENDING') throw new ValidationError('Only PENDING approvals can be approved');

  return prisma.$transaction(async (tx) => {
    const updatedApproval = await tx.productApproval.update({
      where: { id: approvalId },
      data: { status: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() },
    });

    await tx.product.update({ where: { id: approval.productId }, data: { status: 'PUBLISHED' } });

    return updatedApproval;
  }).then(async (res) => {
    await invalidateVendorCache(res.vendorId);
    sendNotification({
      vendorId: res.vendorId,
      type: 'PRODUCT_APPROVED',
      title: '✅ Product Approved',
      body: 'Your product has been approved and is now visible to customers.',
      data: { productId: res.productId },
    }).catch(() => {});
    return res;
  });
}

export async function rejectProductApproval(approvalId: string, adminId: string, reason: string) {
  const approval = await prisma.productApproval.findUnique({ where: { id: approvalId } });
  if (!approval) throw new NotFoundError('Approval request not found');

  return prisma.$transaction(async (tx) => {
    const updatedApproval = await tx.productApproval.update({
      where: { id: approvalId },
      data: { status: 'REJECTED', rejectionReason: reason, reviewedBy: adminId, reviewedAt: new Date() },
    });

    await tx.product.update({ where: { id: approval.productId }, data: { status: 'REJECTED' } });

    return updatedApproval;
  }).then((res) => {
    sendNotification({
      vendorId: res.vendorId,
      type: 'PRODUCT_REJECTED',
      title: '❌ Product Rejected',
      body: `Your product was rejected. Reason: ${reason}`,
      data: { productId: res.productId },
    }).catch(() => {});
    return res;
  });
}

export async function requestProductChanges(approvalId: string, adminId: string, notes: string) {
  const approval = await prisma.productApproval.findUnique({ where: { id: approvalId } });
  if (!approval) throw new NotFoundError('Approval request not found');

  await prisma.productApproval.update({
    where: { id: approvalId },
    data: { status: 'CHANGES_REQUESTED', adminNotes: notes, reviewedBy: adminId, reviewedAt: new Date() },
  });

  await prisma.product.update({ where: { id: approval.productId }, data: { status: 'DRAFT' } });

  sendNotification({
    vendorId: approval.vendorId,
    type: 'PRODUCT_CHANGES_REQUESTED',
    title: '✏️ Changes Requested for Your Product',
    body: `Admin has requested changes: ${notes}`,
    data: { productId: approval.productId },
  }).catch(() => {});

  return approval;
}

// ─── Admin: Offer Approval ────────────────────────────────────────────────────

export async function listPendingOffers(page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    prisma.offer.findMany({
      where: { approvalStatus: 'PENDING', scope: 'VENDOR' },
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: { vendor: { select: { id: true, shopName: true } } },
    }),
    prisma.offer.count({ where: { approvalStatus: 'PENDING', scope: 'VENDOR' } }),
  ]);
  return { items, total, page, limit };
}

export async function approveOffer(offerId: string) {
  return prisma.offer.update({ where: { id: offerId }, data: { approvalStatus: 'APPROVED', isActive: true } });
}

export async function rejectOffer(offerId: string, reason: string) {
  return prisma.offer.update({ where: { id: offerId }, data: { approvalStatus: 'REJECTED', isActive: false } });
}

// ─── Buyer Enquiries / Leads (IndiaMART Style) ────────────────────────────────

export async function listVendorEnquiries(vendorId: string, status?: string, page = 1, limit = 30) {
  const skip = (page - 1) * limit;
  const where: any = { vendorId, ...(status ? { status } : {}) };
  const [items, total, newCount] = await Promise.all([
    prisma.bulkEnquiry.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        product: {
          select: { id: true, name: true, unit: true, sellingPrice: true, images: { take: 1, select: { url: true } } },
        },
        customer: { select: { id: true, name: true, phone: true } },
      },
    }),
    prisma.bulkEnquiry.count({ where }),
    prisma.bulkEnquiry.count({ where: { vendorId, status: 'NEW' } }),
  ]);
  return { items, total, newCount, page, limit };
}

export async function updateVendorEnquiry(
  vendorId: string,
  enquiryId: string,
  data: { status?: string; quotedPrice?: number | null; vendorReply?: string | null },
) {
  const enquiry = await prisma.bulkEnquiry.findFirst({
    where: { id: enquiryId, vendorId },
    include: {
      vendor: { select: { shopName: true } },
      product: { select: { name: true } },
    },
  });
  if (!enquiry) throw new NotFoundError('Enquiry not found');

  const updated = await prisma.bulkEnquiry.update({
    where: { id: enquiryId },
    data: {
      ...(data.status ? { status: data.status } : {}),
      ...(data.quotedPrice !== undefined ? { quotedPrice: data.quotedPrice } : {}),
      ...(data.vendorReply !== undefined ? { vendorReply: data.vendorReply } : {}),
    },
    include: {
      product: {
        select: { id: true, name: true, unit: true, sellingPrice: true, images: { take: 1, select: { url: true } } },
      },
      customer: { select: { id: true, name: true, phone: true } },
    },
  });

  if (enquiry.customerId && (data.status === 'QUOTED' || data.vendorReply || data.quotedPrice != null)) {
    const productLabel = enquiry.product?.name || 'your bulk enquiry';
    const quotePart = data.quotedPrice != null ? ` Quote: ₹${Number(data.quotedPrice).toFixed(0)}.` : '';
    const replyPart = data.vendorReply ? ` "${data.vendorReply}"` : '';
    sendNotification({
      customerId: enquiry.customerId,
      type: 'ENQUIRY_QUOTED',
      title: `💬 Quote from ${enquiry.vendor.shopName}`,
      body: `Reply for ${productLabel}:${quotePart}${replyPart}`,
      data: { enquiryId: enquiry.id, productId: enquiry.productId, vendorId },
    }).catch(() => {});
  }

  return updated;
}

// ─── Cache ─────────────────────────────────────────────────────────────────────

async function invalidateVendorCache(vendorId: string) {
  await Promise.all([
    cacheDelPattern('home:feed:*'),
    cacheDelPattern('shops:base:*'),
    cacheDel(`shop:detail:${vendorId}`),
    cacheDelPattern(`shop:products:${vendorId}:*`),
    cacheDel(`shop:${vendorId}:products`),
    cacheDel(`vendor:dash:${vendorId}`),
  ]);
}

export async function assertVendorAccess(userId: string, vendorId: string | null | undefined) {
  if (!vendorId || userId !== vendorId) throw new ForbiddenError('Access denied');
}

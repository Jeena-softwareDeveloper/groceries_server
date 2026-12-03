import { prisma } from '../../lib/prisma.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { getSettings } from '../admin/settings/settings.service.js';
import { cacheDelPattern } from '../../lib/redis.js';
import { sendNotification } from '../notification/notification.service.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function isVendorPremiumActive(vendor: { isVerified?: boolean | null; premiumExpiresAt?: Date | null }) {
  if (!vendor?.isVerified) return false;
  if (!vendor.premiumExpiresAt) return true; // lifetime / no expiration set
  return new Date(vendor.premiumExpiresAt) > new Date();
}

// ─── Vendor: Premium & Verification ───────────────────────────────────────────

export async function getPremiumConfig() {
  const settings = await getSettings();
  const config = (settings.premiumSeller as any) || {};
  return {
    upiId: config.upiId || 'alltimemarket@upi',
    merchantName: config.merchantName || 'All Time Market',
    qrCodeUrl: config.qrCodeUrl || '',
    price: Number(config.price) || 499,
    originalPrice: Number(config.originalPrice) || 999,
    durationDays: Number(config.durationDays) || 30,
    guaranteeAmount: config.guaranteeAmount || '2,00,000',
    guaranteeText: config.guaranteeText || '₹2,00,000 Buyer Guarantee',
    offerText: config.offerText || 'Special Launch Offer 50% OFF',
    benefits: config.benefits?.length ? config.benefits : [
      'Official Blue Tick Badge on store & products',
      '₹2,00,000 Transaction & Quality Guarantee badge for buyers',
      'Higher ranking in buyer search results',
      'Verified Supplier trust badge',
      'Priority customer support',
      'Featured seller placement',
    ],
    plans: config.plans?.length ? config.plans : [
      { id: '1_MONTH', name: '1 Month', price: 499, originalPrice: 999, durationDays: 30, popular: false },
      { id: '3_MONTHS', name: '3 Months', price: 1299, originalPrice: 2999, durationDays: 90, popular: true },
      { id: '1_YEAR', name: '1 Year', price: 3999, originalPrice: 9999, durationDays: 365, popular: false },
    ],
  };
}

export async function getVendorPremiumStatus(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: {
      id: true,
      shopName: true,
      code: true,
      isVerified: true,
      premiumExpiresAt: true,
      premiumPlanId: true,
    },
  });
  if (!vendor) throw new NotFoundError('Vendor not found');

  const now = new Date();
  let isVerified = Boolean(vendor.isVerified);
  let isExpired = false;

  if (vendor.isVerified && vendor.premiumExpiresAt && now > new Date(vendor.premiumExpiresAt)) {
    // Expired — automatically update DB
    await prisma.vendor.update({
      where: { id: vendorId },
      data: { isVerified: false },
    });
    isVerified = false;
    isExpired = true;
    await cacheDelPattern('home:feed:*');
  }

  let daysRemaining = 0;
  if (isVerified && vendor.premiumExpiresAt) {
    const diffTime = new Date(vendor.premiumExpiresAt).getTime() - now.getTime();
    daysRemaining = Math.max(0, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));
  }

  const [latestRequest, history, config] = await Promise.all([
    prisma.vendorVerificationRequest.findFirst({
      where: { vendorId },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.vendorVerificationRequest.findMany({
      where: { vendorId },
      orderBy: { createdAt: 'desc' },
      take: 10,
    }),
    getPremiumConfig(),
  ]);

  return {
    isVerified,
    isExpired,
    daysRemaining,
    premiumExpiresAt: vendor.premiumExpiresAt,
    premiumPlanId: vendor.premiumPlanId,
    latestRequest,
    history,
    config,
  };
}

export async function submitVerificationPayment(
  vendorId: string,
  data: {
    planId?: string;
    planName?: string;
    amount: number;
    durationDays?: number;
    upiId: string;
    utrNumber: string;
    screenshotUrl: string;
  }
) {
  const { planId = '1_MONTH', planName = '1 Month Premium Badge', amount, durationDays = 30, upiId, utrNumber, screenshotUrl } = data;

  if (!utrNumber || utrNumber.trim().length < 4) {
    throw new ValidationError('Valid UTR / Reference number is required');
  }
  if (!screenshotUrl || !screenshotUrl.trim()) {
    throw new ValidationError('Payment screenshot is required');
  }
  if (!amount || amount <= 0) {
    throw new ValidationError('Valid payment amount is required');
  }

  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId } });
  if (!vendor) throw new NotFoundError('Vendor not found');

  // Check if an existing PENDING request exists
  const existingPending = await prisma.vendorVerificationRequest.findFirst({
    where: { vendorId, status: 'PENDING' },
  });

  let request;
  if (existingPending) {
    // Update existing pending request with new details
    request = await prisma.vendorVerificationRequest.update({
      where: { id: existingPending.id },
      data: {
        planId,
        planName,
        amount,
        durationDays,
        upiId,
        utrNumber: utrNumber.trim(),
        screenshotUrl,
        adminNotes: null,
        rejectionReason: null,
      },
    });
  } else {
    request = await prisma.vendorVerificationRequest.create({
      data: {
        vendorId,
        planId,
        planName,
        amount,
        durationDays,
        upiId,
        utrNumber: utrNumber.trim(),
        screenshotUrl,
        status: 'PENDING',
      },
    });
  }

  // NOTE: Badge is NOT activated here. Admin must verify payment.
  return request;
}

// ─── Admin: Verification Management ──────────────────────────────────────────

export async function listVerificationRequests(status?: string, page = 1, limit = 20, search?: string) {
  const skip = (page - 1) * limit;
  const where: any = {};
  if (status && status !== 'ALL') {
    where.status = status;
  }
  if (search && search.trim()) {
    where.OR = [
      { utrNumber: { contains: search.trim() } },
      { vendor: { shopName: { contains: search.trim() } } },
      { vendor: { phone: { contains: search.trim() } } },
      { vendor: { code: { contains: search.trim() } } },
    ];
  }

  const [items, total, pendingCount, approvedCount, rejectedCount] = await Promise.all([
    prisma.vendorVerificationRequest.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        vendor: {
          select: {
            id: true,
            shopName: true,
            phone: true,
            code: true,
            email: true,
            logoUrl: true,
            isVerified: true,
            premiumExpiresAt: true,
          },
        },
      },
    }),
    prisma.vendorVerificationRequest.count({ where }),
    prisma.vendorVerificationRequest.count({ where: { status: 'PENDING' } }),
    prisma.vendorVerificationRequest.count({ where: { status: 'APPROVED' } }),
    prisma.vendorVerificationRequest.count({ where: { status: 'REJECTED' } }),
  ]);

  return {
    items,
    total,
    page,
    limit,
    counts: {
      pending: pendingCount,
      approved: approvedCount,
      rejected: rejectedCount,
      all: pendingCount + approvedCount + rejectedCount,
    },
  };
}

export async function approveVerificationRequest(requestId: string, adminId: string, customDurationDays?: number) {
  const request = await prisma.vendorVerificationRequest.findUnique({
    where: { id: requestId },
    include: { vendor: true },
  });
  if (!request) throw new NotFoundError('Verification request not found');
  if (request.status === 'APPROVED') throw new ValidationError('Request is already approved');

  const now = new Date();
  const duration = customDurationDays ?? request.durationDays ?? 30;

  // If vendor already has an active subscription, extend from existing expiry
  let startsAt = now;
  if (request.vendor.isVerified && request.vendor.premiumExpiresAt && new Date(request.vendor.premiumExpiresAt) > now) {
    startsAt = new Date(request.vendor.premiumExpiresAt);
  }
  const expiresAt = new Date(startsAt.getTime() + duration * 24 * 60 * 60 * 1000);

  return prisma.$transaction(async (tx) => {
    // 1. Update verification request
    const updatedRequest = await tx.vendorVerificationRequest.update({
      where: { id: requestId },
      data: {
        status: 'APPROVED',
        reviewedBy: adminId,
        reviewedAt: now,
        startsAt: now,
        expiresAt,
        rejectionReason: null,
      },
    });

    // 2. Activate Blue Tick on Vendor
    await tx.vendor.update({
      where: { id: request.vendorId },
      data: {
        isVerified: true,
        premiumExpiresAt: expiresAt,
        premiumPlanId: request.planId,
      },
    });

    return updatedRequest;
  }).then(async (res) => {
    await cacheDelPattern('home:feed:*');
    const expDateStr = res.expiresAt
      ? res.expiresAt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
      : '';
    sendNotification({
      vendorId: res.vendorId,
      type: 'PREMIUM_APPROVED',
      title: '🌟 Premium Blue Tick Activated!',
      body: `Congratulations! Your payment for ${res.planName} (₹${res.amount}) has been verified. Your Blue Tick badge is now active until ${expDateStr}.`,
      data: { requestId: res.id, expiresAt: res.expiresAt?.toISOString() },
    }).catch(() => {});

    // Trigger referral bonus days (Vendor) & recurring salary commission (Referring Customer)
    const { handleVendorVerificationReferral } = await import('../referral/referral.service.js');
    await handleVendorVerificationReferral(res.id).catch((err) =>
      console.error('[VerificationReferralError]', err),
    );

    return res;
  });
}

export async function rejectVerificationRequest(requestId: string, adminId: string, reason: string) {
  const request = await prisma.vendorVerificationRequest.findUnique({
    where: { id: requestId },
  });
  if (!request) throw new NotFoundError('Verification request not found');

  const updated = await prisma.vendorVerificationRequest.update({
    where: { id: requestId },
    data: {
      status: 'REJECTED',
      rejectionReason: reason,
      reviewedBy: adminId,
      reviewedAt: new Date(),
    },
  });

  // Notify Vendor (In-App + Push)
  sendNotification({
    vendorId: request.vendorId,
    type: 'PREMIUM_REJECTED',
    title: '❌ Verification Payment Rejected',
    body: `Your payment verification was rejected. Reason: ${reason}. Please re-check UTR and submit again.`,
    data: { requestId: request.id, reason },
  }).catch(() => {});

  return updated;
}

export async function manageVendorSubscription(
  vendorId: string,
  data: { isVerified: boolean; expiresAt?: string | null; adminId?: string }
) {
  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId } });
  if (!vendor) throw new NotFoundError('Vendor not found');

  const updated = await prisma.vendor.update({
    where: { id: vendorId },
    data: {
      isVerified: data.isVerified,
      premiumExpiresAt: data.expiresAt ? new Date(data.expiresAt) : (data.isVerified ? vendor.premiumExpiresAt : null),
    },
  });
  await cacheDelPattern('home:feed:*');
  return updated;
}

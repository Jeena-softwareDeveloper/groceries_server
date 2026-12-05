import { prisma } from '../../lib/prisma.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { getSettings } from '../admin/settings/settings.service.js';
import { cacheDel, cacheDelPattern } from '../../lib/redis.js';
import { sendNotification } from '../notification/notification.service.js';
import { createAuditLog } from '../audit/audit.service.js';
import { env } from '../../config/env.js';
import {
  createCashfreePaymentLink,
  getCashfreePaymentLink,
  isCashfreeConfigured,
} from '../../lib/cashfree.js';
import {
  createRazorpayOrder,
  createRazorpayPaymentLink,
  getPublicRazorpayKeyId,
  getRazorpayOrder,
  getRazorpayPaymentLink,
  isRazorpayConfigured,
  verifyRazorpayPaymentSignature,
} from '../../lib/razorpay.js';

const inFlightCashfreeVerifications = new Map<string, Promise<any>>();
const inFlightRazorpayVerifications = new Map<string, Promise<any>>();

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function isVendorPremiumActive(vendor: { isVerified?: boolean | null; premiumExpiresAt?: Date | null }) {
  if (!vendor?.isVerified) return false;
  if (!vendor.premiumExpiresAt) return true; // lifetime / no expiration set
  return new Date(vendor.premiumExpiresAt) > new Date();
}

function calculateSubscriptionExpiresAt(
  vendor: { isVerified?: boolean | null; premiumExpiresAt?: Date | null },
  durationDays: number,
  now = new Date(),
): Date {
  // If vendor already has an active subscription, extend from existing expiry
  let anchorStart = now;
  if (vendor.isVerified && vendor.premiumExpiresAt && new Date(vendor.premiumExpiresAt) > now) {
    anchorStart = new Date(vendor.premiumExpiresAt);
  }
  return new Date(anchorStart.getTime() + durationDays * 24 * 60 * 60 * 1000);
}

async function runPostActivationEffects(res: {
  id: string;
  vendorId: string;
  planName: string;
  amount: unknown;
  expiresAt: Date | null;
}) {
  await Promise.all([
    cacheDelPattern('home:feed:*'),
    cacheDelPattern('shops:base:*'),
    cacheDel(`shop:detail:${res.vendorId}`),
  ]);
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

  createAuditLog({
    actorType: 'VENDOR',
    actorId: res.vendorId,
    action: 'VENDOR_SUBSCRIPTION_ACTIVATED',
    entityType: 'VENDOR',
    entityId: res.vendorId,
    details: { requestId: res.id, planName: res.planName, amount: Number(res.amount) },
  }).catch(() => {});
}

function normalizeCustomerPhone(rawPhone?: string | null): string {
  const digits = (rawPhone || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return '9999999999';
}

function getCashfreeWebhookUrl(): string | undefined {
  try {
    const parsed = new URL(env.IMAGE_BASE_URL);
    if (parsed.protocol === 'https:') {
      return `${parsed.origin}/api/v1/webhooks/cashfree`;
    }
  } catch {
    // Ignore malformed IMAGE_BASE_URL
  }
  return undefined;
}

// ─── Vendor: Premium & Verification ───────────────────────────────────────────

export async function getPremiumConfig() {
  const settings = await getSettings();
  const config = (settings.premiumSeller as any) || {};
  return {
    upiId: config.upiId || '',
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
    cashfreeEnabled: isCashfreeConfigured(),
    razorpayEnabled: isRazorpayConfigured(),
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
    await Promise.all([
      cacheDelPattern('home:feed:*'),
      cacheDelPattern('shops:base:*'),
      cacheDel(`shop:detail:${vendorId}`),
    ]);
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

export async function createCashfreePremiumLink(vendorId: string, requestedPlanId?: string) {
  const [vendor, config] = await Promise.all([
    prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, shopName: true, phone: true, email: true },
    }),
    getPremiumConfig(),
  ]);
  if (!vendor) throw new NotFoundError('Vendor not found');

  const plan = (requestedPlanId
    ? config.plans.find((p: any) => p.id === requestedPlanId)
    : undefined) || config.plans[0];

  if (!plan || Number(plan.price) <= 0) {
    throw new ValidationError('Invalid premium subscription plan');
  }

  const amount = Number(plan.price);
  const durationDays = Number(plan.durationDays) || 30;
  const planId = String(plan.id || '1_MONTH');
  const planName = String(plan.name || 'Premium Blue Tick');
  const linkId = `atm_bt_${vendor.id.slice(-8)}_${Date.now().toString(36)}`;
  const expiryIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();

  const cfLink = await createCashfreePaymentLink({
    linkId,
    amount,
    purpose: `Premium Blue Tick - ${planName} (${vendor.shopName})`.slice(0, 100),
    customerPhone: normalizeCustomerPhone(vendor.phone),
    customerEmail: vendor.email?.includes('@') ? vendor.email : 'vendor@alltimemarket.in',
    customerName: (vendor.shopName || 'All Time Market Vendor').slice(0, 80),
    expiryIso,
    notifyUrl: getCashfreeWebhookUrl(),
    notes: {
      type: 'VENDOR_BLUE_TICK',
      vendorId: vendor.id,
      planId,
      planName,
      durationDays: String(durationDays),
      amount: String(amount),
    },
  });

  return {
    linkId: cfLink.link_id,
    cfLinkId: cfLink.cf_link_id,
    linkUrl: cfLink.link_url,
    status: cfLink.link_status,
    amount,
    planId,
    planName,
    durationDays,
    expiresAt: cfLink.link_expiry_time || expiryIso,
  };
}

export async function verifyCashfreePremiumLink(expectedVendorId: string | undefined, linkId: string) {
  const cleanLinkId = (linkId || '').trim();
  if (!cleanLinkId) {
    throw new ValidationError('Payment link ID is required');
  }

  const existingPromise = inFlightCashfreeVerifications.get(cleanLinkId);
  if (existingPromise) {
    return existingPromise;
  }

  const task = (async () => {
    const existingApproved = await prisma.vendorVerificationRequest.findFirst({
      where: { utrNumber: cleanLinkId, status: 'APPROVED' },
    });
    if (existingApproved) {
      if (expectedVendorId && existingApproved.vendorId !== expectedVendorId) {
        throw new ForbiddenError('This payment does not belong to your vendor account');
      }
      return {
        verified: true,
        alreadyProcessed: true,
        status: 'PAID',
        linkId: cleanLinkId,
        request: existingApproved,
        expiresAt: existingApproved.expiresAt,
      };
    }

    const cfLink = await getCashfreePaymentLink(cleanLinkId);
    const notes = cfLink.link_notes || {};
    const resolvedVendorId = notes.vendorId || expectedVendorId;

    if (expectedVendorId && notes.vendorId && notes.vendorId !== expectedVendorId) {
      throw new ForbiddenError('This payment link belongs to a different account');
    }
    if (!resolvedVendorId) {
      throw new ValidationError('Vendor metadata missing on payment link');
    }

    const amountPaid = Number(cfLink.link_amount_paid || 0);
    const expectedAmount = Number(cfLink.link_amount || 0);

    if (cfLink.link_status !== 'PAID' || amountPaid < expectedAmount) {
      return {
        verified: false,
        alreadyProcessed: false,
        status: cfLink.link_status,
        linkId: cfLink.link_id,
        linkUrl: cfLink.link_url,
        amountPaid,
      };
    }

    const [vendor, config] = await Promise.all([
      prisma.vendor.findUnique({ where: { id: resolvedVendorId } }),
      getPremiumConfig(),
    ]);
    if (!vendor) throw new NotFoundError('Vendor not found');

    const matchedPlan = notes.planId
      ? config.plans.find((p: any) => p.id === notes.planId)
      : undefined;
    const planId = notes.planId || matchedPlan?.id || '1_MONTH';
    const planName = notes.planName || matchedPlan?.name || 'Premium Blue Tick';
    const durationDays = Number(notes.durationDays) || Number(matchedPlan?.durationDays) || 30;
    const paidAmount = amountPaid || Number(matchedPlan?.price) || expectedAmount;

    const now = new Date();
    const txResult = await prisma.$transaction(async (tx) => {
      const raceExisting = await tx.vendorVerificationRequest.findFirst({
        where: { utrNumber: cleanLinkId, status: 'APPROVED' },
      });
      if (raceExisting) {
        return { request: raceExisting, newlyActivated: false };
      }

      const expiresAt = calculateSubscriptionExpiresAt(vendor, durationDays, now);

      const created = await tx.vendorVerificationRequest.create({
        data: {
          vendorId: vendor.id,
          planId,
          planName,
          amount: paidAmount,
          durationDays,
          upiId: 'CASHFREE',
          utrNumber: cleanLinkId,
          screenshotUrl: `cashfree://link/${cfLink.cf_link_id}`,
          status: 'APPROVED',
          adminNotes: `Auto-verified via Cashfree (cf_link_id: ${cfLink.cf_link_id})`,
          reviewedBy: 'CASHFREE_AUTO',
          reviewedAt: now,
          startsAt: now,
          expiresAt,
        },
      });

      await tx.vendor.update({
        where: { id: vendor.id },
        data: {
          isVerified: true,
          premiumExpiresAt: expiresAt,
          premiumPlanId: planId,
        },
      });

      return { request: created, newlyActivated: true };
    });

    if (txResult.newlyActivated) {
      await runPostActivationEffects(txResult.request);
    }

    return {
      verified: true,
      alreadyProcessed: !txResult.newlyActivated,
      status: 'PAID',
      linkId: cleanLinkId,
      request: txResult.request,
      expiresAt: txResult.request.expiresAt,
    };
  })();

  inFlightCashfreeVerifications.set(cleanLinkId, task);
  try {
    return await task;
  } finally {
    inFlightCashfreeVerifications.delete(cleanLinkId);
  }
}

export async function createRazorpayPremiumLink(vendorId: string, requestedPlanId?: string) {
  const [vendor, config] = await Promise.all([
    prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, shopName: true, phone: true, email: true },
    }),
    getPremiumConfig(),
  ]);
  if (!vendor) throw new NotFoundError('Vendor not found');

  const plan =
    (requestedPlanId ? config.plans.find((p: any) => p.id === requestedPlanId) : undefined) ||
    config.plans[0];

  if (!plan || Number(plan.price) <= 0) {
    throw new ValidationError('Invalid premium subscription plan');
  }

  const amount = Number(plan.price);
  const durationDays = Number(plan.durationDays) || 30;
  const planId = String(plan.id || '1_MONTH');
  const planName = String(plan.name || 'Premium Blue Tick');
  const referenceId = `atm_rzp_bt_${vendor.id.slice(-8)}_${Date.now().toString(36)}`;

  const rzpLink = await createRazorpayPaymentLink({
    referenceId,
    amount,
    purpose: `Premium Blue Tick - ${planName} (${vendor.shopName})`,
    customerPhone: normalizeCustomerPhone(vendor.phone),
    customerEmail: vendor.email?.includes('@') ? vendor.email : 'vendor@alltimemarket.in',
    customerName: (vendor.shopName || 'All Time Market Vendor').slice(0, 80),
    notes: {
      kind: 'VENDOR_BLUE_TICK',
      vendorId: vendor.id,
      planId,
      planName,
      durationDays: String(durationDays),
      amount: String(amount),
    },
    expireMinutes: 30,
  });

  return {
    linkId: rzpLink.id,
    referenceId,
    linkUrl: rzpLink.short_url,
    status: rzpLink.status,
    amount,
    planId,
    planName,
    durationDays,
    expiresAt: rzpLink.expire_by ? new Date(rzpLink.expire_by * 1000).toISOString() : null,
  };
}

export async function verifyRazorpayPremiumLink(expectedVendorId: string | undefined, linkId: string) {
  const cleanLinkId = (linkId || '').trim();
  if (!cleanLinkId) {
    throw new ValidationError('Payment link ID is required');
  }

  const existingPromise = inFlightRazorpayVerifications.get(cleanLinkId);
  if (existingPromise) {
    return existingPromise;
  }

  const task = (async () => {
    const existingApproved = await prisma.vendorVerificationRequest.findFirst({
      where: { utrNumber: cleanLinkId, status: 'APPROVED' },
    });
    if (existingApproved) {
      if (expectedVendorId && existingApproved.vendorId !== expectedVendorId) {
        throw new ForbiddenError('This payment does not belong to your vendor account');
      }
      return {
        verified: true,
        alreadyProcessed: true,
        status: 'PAID',
        linkId: cleanLinkId,
        request: existingApproved,
        expiresAt: existingApproved.expiresAt,
      };
    }

    const rzpLink = await getRazorpayPaymentLink(cleanLinkId);
    const notes = rzpLink.notes || {};
    const resolvedVendorId = notes.vendorId || expectedVendorId;

    if (expectedVendorId && notes.vendorId && notes.vendorId !== expectedVendorId) {
      throw new ForbiddenError('This payment link belongs to a different account');
    }
    if (!resolvedVendorId) {
      throw new ValidationError('Vendor metadata missing on payment link');
    }

    const amountPaidPaise = Number(rzpLink.amount_paid || 0);
    const expectedPaise = Number(rzpLink.amount || 0);

    if (rzpLink.status !== 'paid' || amountPaidPaise < expectedPaise) {
      return {
        verified: false,
        alreadyProcessed: false,
        status: String(rzpLink.status).toUpperCase(),
        linkId: rzpLink.id,
        linkUrl: rzpLink.short_url,
        amountPaid: amountPaidPaise / 100,
      };
    }

    const [vendor, config] = await Promise.all([
      prisma.vendor.findUnique({ where: { id: resolvedVendorId } }),
      getPremiumConfig(),
    ]);
    if (!vendor) throw new NotFoundError('Vendor not found');

    const matchedPlan = notes.planId
      ? config.plans.find((p: any) => p.id === notes.planId)
      : undefined;
    const planId = notes.planId || matchedPlan?.id || '1_MONTH';
    const planName = notes.planName || matchedPlan?.name || 'Premium Blue Tick';
    const durationDays = Number(notes.durationDays) || Number(matchedPlan?.durationDays) || 30;
    const paidAmount = amountPaidPaise / 100 || Number(matchedPlan?.price) || expectedPaise / 100;

    const capturedPay =
      rzpLink.payments?.find((p) => p.status === 'captured') || rzpLink.payments?.[0];
    const payRef = capturedPay?.payment_id || rzpLink.id;

    const txResult = await activatePaidRazorpayPremiumInTx({
      vendor,
      planId,
      planName,
      durationDays,
      paidAmount,
      uniqueRef: cleanLinkId,
      payRef,
    });

    if (txResult.newlyActivated) {
      await runPostActivationEffects(txResult.request);
    }

    return {
      verified: true,
      alreadyProcessed: !txResult.newlyActivated,
      status: 'PAID',
      linkId: cleanLinkId,
      request: txResult.request,
      expiresAt: txResult.request.expiresAt,
    };
  })();

  inFlightRazorpayVerifications.set(cleanLinkId, task);
  try {
    return await task;
  } finally {
    inFlightRazorpayVerifications.delete(cleanLinkId);
  }
}

async function activatePaidRazorpayPremiumInTx(params: {
  vendor: { id: string; isVerified: boolean | null; premiumExpiresAt: Date | null };
  planId: string;
  planName: string;
  durationDays: number;
  paidAmount: number;
  uniqueRef: string;
  payRef: string;
}) {
  const { vendor, planId, planName, durationDays, paidAmount, uniqueRef, payRef } = params;
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const raceExisting = await tx.vendorVerificationRequest.findFirst({
      where: { utrNumber: uniqueRef, status: 'APPROVED' },
    });
    if (raceExisting) {
      return { request: raceExisting, newlyActivated: false };
    }

    const expiresAt = calculateSubscriptionExpiresAt(vendor, durationDays, now);

    const created = await tx.vendorVerificationRequest.create({
      data: {
        vendorId: vendor.id,
        planId,
        planName,
        amount: paidAmount,
        durationDays,
        upiId: 'RAZORPAY',
        utrNumber: uniqueRef,
        screenshotUrl: `razorpay://payment/${payRef}`,
        status: 'APPROVED',
        adminNotes: `Auto-verified via Razorpay (pay_id: ${payRef})`,
        reviewedBy: 'RAZORPAY_AUTO',
        reviewedAt: now,
        startsAt: now,
        expiresAt,
      },
    });

    await tx.vendor.update({
      where: { id: vendor.id },
      data: {
        isVerified: true,
        premiumExpiresAt: expiresAt,
        premiumPlanId: planId,
      },
    });

    return { request: created, newlyActivated: true };
  });
}

export async function createRazorpayPremiumOrder(vendorId: string, requestedPlanId?: string) {
  const [vendor, config] = await Promise.all([
    prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, shopName: true, phone: true, email: true },
    }),
    getPremiumConfig(),
  ]);
  if (!vendor) throw new NotFoundError('Vendor not found');

  const plan =
    (requestedPlanId ? config.plans.find((p: any) => p.id === requestedPlanId) : undefined) ||
    config.plans[0];

  if (!plan || Number(plan.price) <= 0) {
    throw new ValidationError('Invalid premium subscription plan');
  }

  const amount = Number(plan.price);
  const durationDays = Number(plan.durationDays) || 30;
  const planId = String(plan.id || '1_MONTH');
  const planName = String(plan.name || 'Premium Blue Tick');
  const receipt = `bt_${vendor.id.slice(-10)}_${Date.now().toString(36)}`;

  const rzpOrder = await createRazorpayOrder({
    amount,
    receipt,
    notes: {
      kind: 'VENDOR_BLUE_TICK',
      vendorId: vendor.id,
      planId,
      planName,
      durationDays: String(durationDays),
      amount: String(amount),
    },
  });

  return {
    keyId: getPublicRazorpayKeyId(),
    razorpayOrderId: rzpOrder.id,
    amountPaise: rzpOrder.amount,
    currency: rzpOrder.currency,
    amount,
    planId,
    planName,
    durationDays,
    prefill: {
      name: (vendor.shopName || 'All Time Market Vendor').slice(0, 80),
      contact: normalizeCustomerPhone(vendor.phone),
      email: vendor.email?.includes('@') ? vendor.email : 'vendor@alltimemarket.in',
    },
  };
}

export async function verifyRazorpayPremiumOrderSignature(
  vendorId: string,
  payload: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  },
) {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = payload;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    throw new ValidationError('Missing Razorpay payment signature fields');
  }

  if (
    !verifyRazorpayPaymentSignature({
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
    })
  ) {
    throw new ValidationError('Invalid Razorpay payment signature');
  }

  const existingApproved = await prisma.vendorVerificationRequest.findFirst({
    where: { utrNumber: razorpay_order_id, status: 'APPROVED' },
  });
  if (existingApproved) {
    if (existingApproved.vendorId !== vendorId) {
      throw new ForbiddenError('This payment belongs to a different account');
    }
    return {
      verified: true,
      alreadyProcessed: true,
      status: 'PAID',
      request: existingApproved,
      expiresAt: existingApproved.expiresAt,
    };
  }

  const [rzpOrder, vendor, config] = await Promise.all([
    getRazorpayOrder(razorpay_order_id),
    prisma.vendor.findUnique({ where: { id: vendorId } }),
    getPremiumConfig(),
  ]);
  if (!vendor) throw new NotFoundError('Vendor not found');

  const notes = rzpOrder.notes || {};
  if (notes.vendorId && notes.vendorId !== vendorId) {
    throw new ForbiddenError('This order belongs to a different vendor account');
  }

  const matchedPlan = notes.planId
    ? config.plans.find((p: any) => p.id === notes.planId)
    : undefined;
  const planId = notes.planId || matchedPlan?.id || '1_MONTH';
  const planName = notes.planName || matchedPlan?.name || 'Premium Blue Tick';
  const durationDays = Number(notes.durationDays) || Number(matchedPlan?.durationDays) || 30;
  const paidAmount = Number(rzpOrder.amount) / 100 || Number(matchedPlan?.price) || 499;

  const txResult = await activatePaidRazorpayPremiumInTx({
    vendor,
    planId,
    planName,
    durationDays,
    paidAmount,
    uniqueRef: razorpay_order_id,
    payRef: razorpay_payment_id,
  });

  if (txResult.newlyActivated) {
    await runPostActivationEffects(txResult.request);
  }

  return {
    verified: true,
    alreadyProcessed: !txResult.newlyActivated,
    status: 'PAID',
    request: txResult.request,
    expiresAt: txResult.request.expiresAt,
  };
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
  const expiresAt = calculateSubscriptionExpiresAt(request.vendor, duration, now);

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
    await runPostActivationEffects(res);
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
  await Promise.all([
    cacheDelPattern('home:feed:*'),
    cacheDelPattern('shops:base:*'),
    cacheDel(`shop:detail:${vendorId}`),
  ]);
  return updated;
}

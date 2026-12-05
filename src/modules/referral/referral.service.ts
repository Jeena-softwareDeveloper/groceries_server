import { randomBytes } from 'crypto';
import { prisma } from '../../lib/prisma.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { getSettings } from '../admin/settings/settings.service.js';
import { sendNotification } from '../notification/notification.service.js';
import { cacheDelPattern } from '../../lib/redis.js';
import { createAuditLog } from '../audit/audit.service.js';

export interface ReferralProgramSettings {
  enabled: boolean;
  payoutMode: 'MONTHLY_SALARY' | 'INSTANT';
  salaryDayOfMonth: number;
  firstRechargePct: number;
  renewalPct: number;
  recurringMaxMonths: number;
  vendorBonusDays: number;
  vendorCustomerRewardType: 'BONUS_DAYS' | 'WALLET_CASH';
  vendorCustomerRewardValue: number;
  minWithdrawalAmount: number;
}

export const DEFAULT_REFERRAL_SETTINGS: ReferralProgramSettings = {
  enabled: true,
  payoutMode: 'MONTHLY_SALARY',
  salaryDayOfMonth: 1,
  firstRechargePct: 15,
  renewalPct: 10,
  recurringMaxMonths: 0,
  vendorBonusDays: 7,
  vendorCustomerRewardType: 'BONUS_DAYS',
  vendorCustomerRewardValue: 2,
  minWithdrawalAmount: 500,
};

export async function getReferralSettings(): Promise<ReferralProgramSettings> {
  const settings = await getSettings();
  const raw = (settings.referralProgram as Partial<ReferralProgramSettings>) || {};
  return {
    enabled: raw.enabled ?? DEFAULT_REFERRAL_SETTINGS.enabled,
    payoutMode: raw.payoutMode === 'INSTANT' ? 'INSTANT' : 'MONTHLY_SALARY',
    salaryDayOfMonth: Math.min(28, Math.max(1, Number(raw.salaryDayOfMonth ?? DEFAULT_REFERRAL_SETTINGS.salaryDayOfMonth))),
    firstRechargePct: Math.max(0, Number(raw.firstRechargePct ?? DEFAULT_REFERRAL_SETTINGS.firstRechargePct)),
    renewalPct: Math.max(0, Number(raw.renewalPct ?? DEFAULT_REFERRAL_SETTINGS.renewalPct)),
    recurringMaxMonths: Math.max(0, Number(raw.recurringMaxMonths ?? DEFAULT_REFERRAL_SETTINGS.recurringMaxMonths)),
    vendorBonusDays: Math.max(0, Number(raw.vendorBonusDays ?? DEFAULT_REFERRAL_SETTINGS.vendorBonusDays)),
    vendorCustomerRewardType: raw.vendorCustomerRewardType === 'WALLET_CASH' ? 'WALLET_CASH' : 'BONUS_DAYS',
    vendorCustomerRewardValue: Math.max(0, Number(raw.vendorCustomerRewardValue ?? DEFAULT_REFERRAL_SETTINGS.vendorCustomerRewardValue)),
    minWithdrawalAmount: Math.max(50, Number(raw.minWithdrawalAmount ?? DEFAULT_REFERRAL_SETTINGS.minWithdrawalAmount)),
  };
}

function toYYYYMM(date: Date, addMonths = 0): string {
  const d = new Date(date.getFullYear(), date.getMonth() + addMonths, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export async function ensureCustomerReferralCode(customerId: string): Promise<string> {
  const existing = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { referralCode: true },
  });
  if (existing?.referralCode) return existing.referralCode;

  for (let i = 0; i < 6; i++) {
    const code = `ATM${randomBytes(3).toString('hex').toUpperCase().slice(0, 5)}`;
    const conflict = await prisma.customer.findUnique({ where: { referralCode: code }, select: { id: true } });
    if (!conflict) {
      const updated = await prisma.customer.update({
        where: { id: customerId },
        data: { referralCode: code },
        select: { referralCode: true },
      });
      return updated.referralCode!;
    }
  }
  const fallback = `ATM${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const updated = await prisma.customer.update({
    where: { id: customerId },
    data: { referralCode: fallback },
    select: { referralCode: true },
  });
  return updated.referralCode!;
}

export type ResolvedReferral =
  | { kind: 'STAFF'; staff: { id: string; code: string; name: string } }
  | { kind: 'CUSTOMER'; customer: { id: string; referralCode: string; name: string | null; phone: string } }
  | {
      kind: 'VENDOR';
      vendor: {
        id: string;
        code: string | null;
        slug: string;
        shopName: string;
        customerId: string | null;
        inviteOfferEnabled: boolean;
        inviteOfferTitle: string | null;
        inviteOfferDiscountType: string | null;
        inviteOfferDiscountVal: unknown;
        inviteOfferMinOrder: unknown;
        inviteCouponId: string | null;
      };
    };

export async function resolveAnyReferralCode(rawCode?: string | null): Promise<ResolvedReferral | null> {
  const clean = rawCode?.trim().toUpperCase();
  if (!clean) return null;

  const staff = await prisma.staff.findFirst({
    where: { OR: [{ code: clean }, { name: rawCode!.trim() }], isActive: true },
    select: { id: true, code: true, name: true },
  });
  if (staff) return { kind: 'STAFF', staff };

  const customer = await prisma.customer.findFirst({
    where: { referralCode: clean },
    select: { id: true, referralCode: true, name: true, phone: true },
  });
  if (customer && customer.referralCode) {
    return { kind: 'CUSTOMER', customer: { ...customer, referralCode: customer.referralCode } };
  }

  const vendor = await prisma.vendor.findFirst({
    where: {
      status: 'APPROVED',
      OR: [{ code: clean }, { slug: rawCode!.trim().toLowerCase() }],
    },
    select: {
      id: true,
      code: true,
      slug: true,
      shopName: true,
      customerId: true,
      inviteOfferEnabled: true,
      inviteOfferTitle: true,
      inviteOfferDiscountType: true,
      inviteOfferDiscountVal: true,
      inviteOfferMinOrder: true,
      inviteCouponId: true,
    },
  });
  if (vendor) return { kind: 'VENDOR', vendor };

  return null;
}

export async function applyReferralForCustomer(customerId: string, rawCode: string) {
  const clean = rawCode.trim().toUpperCase();
  if (!clean) throw new ValidationError('Enter a valid referral or invite code');

  const resolved = await resolveAnyReferralCode(clean);
  if (!resolved) {
    throw new NotFoundError('Referral or invite code not found');
  }

  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, name: true, phone: true, staffId: true, referredByVendorId: true, referredByCustomerId: true },
  });
  if (!customer) throw new NotFoundError('Customer not found');

  if (resolved.kind === 'STAFF') {
    if (!customer.staffId) {
      await prisma.customer.update({ where: { id: customerId }, data: { staffId: resolved.staff.id } });
      await prisma.staffAuditLog
        .create({
          data: {
            staffId: resolved.staff.id,
            action: 'CUSTOMER_ONBOARDED',
            platform: 'App',
            metadata: JSON.stringify({ customerId: customer.id, phone: customer.phone }),
          },
        })
        .catch(() => {});
    }
    return { kind: 'STAFF' as const, code: resolved.staff.code, label: resolved.staff.name };
  }

  if (resolved.kind === 'VENDOR') {
    const v = resolved.vendor;
    if (v.customerId && v.customerId === customerId) {
      throw new ValidationError('You cannot use your own shop invite code');
    }
    if (customer.referredByVendorId) {
      if (customer.referredByVendorId === v.id) {
        return { kind: 'VENDOR' as const, shopName: v.shopName, code: v.code ?? v.slug, alreadyLinked: true };
      }
      throw new ValidationError('A shop invite code has already been applied to your account');
    }

    await prisma.customer.update({
      where: { id: customerId },
      data: { referredByVendorId: v.id },
    });

    const inviteCoupon = v.inviteCouponId
      ? await prisma.coupon.findUnique({ where: { id: v.inviteCouponId }, select: { code: true, isActive: true } })
      : null;

    const offerLine =
      v.inviteOfferEnabled && inviteCoupon?.isActive
        ? ` Use code ${inviteCoupon.code} at checkout for ${v.inviteOfferTitle || 'your welcome discount'}!`
        : '';

    sendNotification({
      customerId,
      type: 'VENDOR_INVITE_JOINED',
      title: `🎁 Joined via ${v.shopName}!`,
      body: `Welcome! You are connected with ${v.shopName}.${offerLine}`,
      data: { vendorId: v.id, couponCode: inviteCoupon?.code ?? null },
    }).catch(() => {});

    const custLabel = customer.name?.trim() || `Customer ••••${customer.phone.slice(-4)}`;
    sendNotification({
      vendorId: v.id,
      type: 'NEW_INVITED_CUSTOMER',
      title: '🎉 New Customer Joined via Your Invite!',
      body: `${custLabel} joined using your shop invite code. You'll earn your reward when they complete their 1st order!`,
      data: { customerId },
    }).catch(() => {});

    return {
      kind: 'VENDOR' as const,
      vendorId: v.id,
      shopName: v.shopName,
      code: v.code ?? v.slug,
      couponCode: v.inviteOfferEnabled && inviteCoupon?.isActive ? inviteCoupon.code : null,
      offerTitle: v.inviteOfferEnabled ? v.inviteOfferTitle : null,
    };
  }

  if (resolved.kind === 'CUSTOMER') {
    const referrer = resolved.customer;
    if (referrer.id === customerId) {
      throw new ValidationError('You cannot use your own referral code');
    }
    if (customer.referredByCustomerId) {
      if (customer.referredByCustomerId === referrer.id) {
        return {
          kind: 'CUSTOMER' as const,
          code: referrer.referralCode,
          label: referrer.name || `Partner (${referrer.referralCode})`,
          alreadyLinked: true,
        };
      }
      throw new ValidationError('A friend or partner referral code is already applied to your account');
    }

    await prisma.customer.update({
      where: { id: customerId },
      data: { referredByCustomerId: referrer.id },
    });

    const friendLabel = customer.name?.trim() || `Customer ••••${customer.phone.slice(-4)}`;
    const referrerLabel = referrer.name?.trim() || referrer.referralCode;

    sendNotification({
      customerId: referrer.id,
      type: 'CUSTOMER_REFERRAL_JOINED',
      title: '👥 New Friend Joined via Your Link!',
      body: `${friendLabel} joined All Time Market using your code! If they register a store & recharge a plan, your wallet commission activates automatically.`,
      data: { referredCustomerId: customerId },
    }).catch(() => {});

    sendNotification({
      customerId,
      type: 'CUSTOMER_REFERRAL_LINKED',
      title: '🎁 Referral Code Linked!',
      body: `You are connected with ${referrerLabel}. Welcome to All Time Market!`,
      data: { referrerCustomerId: referrer.id, code: referrer.referralCode },
    }).catch(() => {});

    createAuditLog({
      actorType: 'CUSTOMER',
      actorId: customerId,
      actorName: friendLabel,
      action: 'CUSTOMER_REFERRAL_LINKED',
      entityType: 'USER',
      entityId: customerId,
      details: { referrerCustomerId: referrer.id, code: referrer.referralCode },
    }).catch(() => {});

    return {
      kind: 'CUSTOMER' as const,
      code: referrer.referralCode,
      label: referrerLabel,
    };
  }

  throw new ValidationError('Referral code could not be applied');
}

export async function getCustomerReferralDashboard(customerId: string) {
  const referralCode = await ensureCustomerReferralCode(customerId);
  const settings = await getReferralSettings();

  const [customer, wallet, referredVendors, referredRequests, referredCustomers, commissions, withdrawals] = await Promise.all([
    prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        referralCode: true,
        referredByCustomer: {
          select: { id: true, name: true, referralCode: true },
        },
        referredByVendor: {
          select: {
            id: true,
            shopName: true,
            code: true,
            slug: true,
            logoUrl: true,
            inviteOfferEnabled: true,
            inviteOfferTitle: true,
            inviteOfferDiscountType: true,
            inviteOfferDiscountVal: true,
            inviteOfferMinOrder: true,
            inviteCouponId: true,
          },
        },
      },
    }),
    prisma.wallet.findUnique({
      where: { customerId },
      select: { balance: true },
    }),
    prisma.vendor.findMany({
      where: { referredByCustomerId: customerId },
      select: {
        id: true,
        shopName: true,
        code: true,
        logoUrl: true,
        status: true,
        isVerified: true,
        premiumExpiresAt: true,
        premiumPlanId: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.vendorRequest.findMany({
      where: { referredByCustomerId: customerId, status: { in: ['DRAFT', 'PENDING', 'MORE_INFO_REQUIRED', 'REJECTED'] } },
      select: { id: true, shopName: true, status: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.customer.findMany({
      where: { referredByCustomerId: customerId },
      select: {
        id: true,
        name: true,
        phone: true,
        createdAt: true,
        vendorRequests: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: { shopName: true, status: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
    }),
    prisma.referralCommission.findMany({
      where: { customerId },
      include: { vendor: { select: { shopName: true, code: true } } },
      orderBy: [{ dueMonth: 'desc' }, { createdAt: 'desc' }],
      take: 50,
    }),
    prisma.walletWithdrawalRequest.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
  ]);

  let inviteCouponCode: string | null = null;
  let inviteCouponAlreadyUsed = false;
  if (customer?.referredByVendor?.inviteCouponId) {
    const c = await prisma.coupon.findUnique({
      where: { id: customer.referredByVendor.inviteCouponId },
      select: { id: true, code: true, isActive: true },
    });
    if (c?.isActive) {
      inviteCouponCode = c.code;
      const usedCount = await prisma.customerCoupon.count({ where: { customerId, couponId: c.id } });
      inviteCouponAlreadyUsed = usedCount > 0;
    }
  }

  const now = new Date();
  const currentMonth = toYYYYMM(now, 0);

  let totalCredited = 0;
  let upcomingSalary = 0;
  let totalScheduled = 0;

  const earnedByVendor = new Map<string, { credited: number; scheduled: number }>();

  for (const row of commissions) {
    const amt = Number(row.commissionAmount);
    const entry = earnedByVendor.get(row.vendorId) ?? { credited: 0, scheduled: 0 };
    if (row.status === 'CREDITED') {
      totalCredited += amt;
      entry.credited += amt;
    } else if (row.status === 'SCHEDULED') {
      totalScheduled += amt;
      entry.scheduled += amt;
      if (row.dueMonth <= currentMonth) {
        upcomingSalary += amt;
      }
    }
    earnedByVendor.set(row.vendorId, entry);
  }

  const activePayingVendors = referredVendors.filter(
    (v) => v.isVerified && (!v.premiumExpiresAt || new Date(v.premiumExpiresAt) > now),
  ).length;

  const estimatedMonthlyFromActive = Math.round(
    (activePayingVendors * 499 * settings.renewalPct) / 100,
  );

  return {
    referralCode,
    shareUrl: `https://refer.alltimemarket.in/refer?ref=${referralCode}`,
    settings,
    walletBalance: Number(wallet?.balance ?? 0),
    stats: {
      totalVendorsReferred: referredVendors.length + referredRequests.length,
      approvedVendorsCount: referredVendors.length,
      referredFriendsCount: referredCustomers.length,
      activePayingVendors,
      totalCredited,
      upcomingSalary,
      totalScheduled,
      estimatedMonthlyFromActive,
    },
    referredFriends: referredCustomers.map((fc) => {
      const vr = fc.vendorRequests?.[0];
      return {
        id: fc.id,
        name: fc.name || `User ••••${fc.phone.slice(-4)}`,
        phoneMasked: `••••••${fc.phone.slice(-4)}`,
        joinedAt: fc.createdAt,
        vendorStatus: vr ? vr.status : null,
        shopName: vr?.shopName || null,
      };
    }),
    referredByPartner: customer?.referredByCustomer
      ? {
          id: customer.referredByCustomer.id,
          name: customer.referredByCustomer.name || customer.referredByCustomer.referralCode,
          code: customer.referredByCustomer.referralCode,
        }
      : null,
    referredVendors: referredVendors.map((v) => {
      const isPlanActive = Boolean(v.isVerified && (!v.premiumExpiresAt || new Date(v.premiumExpiresAt) > now));
      const sums = earnedByVendor.get(v.id) ?? { credited: 0, scheduled: 0 };
      return {
        ...v,
        isPlanActive,
        creditedAmount: sums.credited,
        scheduledAmount: sums.scheduled,
      };
    }),
    pendingApplications: referredRequests,
    commissions: commissions.map((c) => ({
      ...c,
      planAmount: Number(c.planAmount),
      commissionPct: Number(c.commissionPct),
      commissionAmount: Number(c.commissionAmount),
    })),
    withdrawals: withdrawals.map((w) => ({
      ...w,
      amount: Number(w.amount),
    })),
    invitedByVendor: customer?.referredByVendor
      ? {
          id: customer.referredByVendor.id,
          shopName: customer.referredByVendor.shopName,
          code: customer.referredByVendor.code ?? customer.referredByVendor.slug,
          logoUrl: customer.referredByVendor.logoUrl,
          offerEnabled: customer.referredByVendor.inviteOfferEnabled,
          offerTitle: customer.referredByVendor.inviteOfferTitle,
          couponCode: inviteCouponCode,
          alreadyUsed: inviteCouponAlreadyUsed,
        }
      : null,
  };
}

export async function onVendorRequestSubmitted(requestId: string) {
  const req = await prisma.vendorRequest.findUnique({
    where: { id: requestId },
    select: { id: true, shopName: true, customerId: true, referredByCustomerId: true },
  });
  if (!req?.referredByCustomerId || req.referredByCustomerId === req.customerId) return;

  await sendNotification({
    customerId: req.referredByCustomerId,
    type: 'VENDOR_REFERRAL_SUBMITTED',
    title: '🏪 New Shop Referral Registered!',
    body: `${req.shopName || 'A new shop'} applied using your referral code! Once approved and recharged, you'll earn monthly salary commissions.`,
    data: { vendorRequestId: req.id, shopName: req.shopName },
  }).catch(() => {});
}

export async function onVendorRequestApproved(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: { id: true, shopName: true, customerId: true, referredByCustomerId: true },
  });
  if (!vendor?.referredByCustomerId || vendor.referredByCustomerId === vendor.customerId) return;

  await sendNotification({
    customerId: vendor.referredByCustomerId,
    type: 'VENDOR_REFERRAL_APPROVED',
    title: '✅ Referred Shop Approved!',
    body: `${vendor.shopName} is now live on All Time Market! When they recharge a plan, your monthly commission begins automatically.`,
    data: { vendorId: vendor.id, shopName: vendor.shopName },
  }).catch(() => {});
}

export async function handleVendorVerificationReferral(
  verificationRequestId: string,
): Promise<{ bonusDaysAdded: number; commissionTotal: number }> {
  const settings = await getReferralSettings();
  if (!settings.enabled) return { bonusDaysAdded: 0, commissionTotal: 0 };

  const request = await prisma.vendorVerificationRequest.findUnique({
    where: { id: verificationRequestId },
    include: {
      vendor: {
        select: {
          id: true,
          shopName: true,
          customerId: true,
          referredByCustomerId: true,
          referralBonusGranted: true,
          premiumExpiresAt: true,
        },
      },
    },
  });

  if (!request || request.status !== 'APPROVED') return { bonusDaysAdded: 0, commissionTotal: 0 };
  const vendor = request.vendor;
  if (!vendor.referredByCustomerId || vendor.referredByCustomerId === vendor.customerId) {
    return { bonusDaysAdded: 0, commissionTotal: 0 };
  }

  // Prevent duplicate generation for same verificationRequestId
  const alreadyExists = await prisma.referralCommission.count({
    where: { verificationRequestId: request.id },
  });
  if (alreadyExists > 0) return { bonusDaysAdded: 0, commissionTotal: 0 };

  const referrerId = vendor.referredByCustomerId;
  const previousApprovedCount = await prisma.vendorVerificationRequest.count({
    where: {
      vendorId: vendor.id,
      status: 'APPROVED',
      id: { not: request.id },
    },
  });
  const isFirstRecharge = previousApprovedCount === 0;

  if (settings.recurringMaxMonths > 0) {
    const existingCreditedMonths = await prisma.referralCommission.count({
      where: { vendorId: vendor.id, customerId: referrerId, status: { in: ['SCHEDULED', 'CREDITED'] } },
    });
    if (existingCreditedMonths >= settings.recurringMaxMonths) {
      return { bonusDaysAdded: 0, commissionTotal: 0 };
    }
  }

  let bonusDaysAdded = 0;
  if (isFirstRecharge && !vendor.referralBonusGranted && settings.vendorBonusDays > 0 && vendor.premiumExpiresAt) {
    bonusDaysAdded = settings.vendorBonusDays;
    const extendedExpiry = new Date(new Date(vendor.premiumExpiresAt).getTime() + bonusDaysAdded * 86400000);
    await prisma.vendor.update({
      where: { id: vendor.id },
      data: {
        referralBonusGranted: true,
        premiumExpiresAt: extendedExpiry,
      },
    });
    await prisma.vendorVerificationRequest.update({
      where: { id: request.id },
      data: { expiresAt: extendedExpiry },
    });

    sendNotification({
      vendorId: vendor.id,
      type: 'REFERRAL_BONUS_DAYS',
      title: `🎁 +${bonusDaysAdded} Free Bonus Days Added!`,
      body: `Because you registered with a referral code, we added ${bonusDaysAdded} extra days to your Verified Blue Tick plan!`,
      data: { bonusDays: bonusDaysAdded, expiresAt: extendedExpiry.toISOString() },
    }).catch(() => {});
  }

  const pct = isFirstRecharge ? settings.firstRechargePct : settings.renewalPct;
  const planAmt = Number(request.amount || 0);
  const totalCommission = Math.round((planAmt * pct) / 100);
  if (totalCommission <= 0) return { bonusDaysAdded, commissionTotal: 0 };

  const installments = Math.max(1, Math.round((request.durationDays || 30) / 30));
  const baseSlice = Math.floor(totalCommission / installments);
  const remainder = totalCommission - baseSlice * installments;
  const now = new Date();

  const createdRows = await prisma.$transaction(async (tx) => {
    const rows = [];
    for (let i = 0; i < installments; i++) {
      const sliceAmt = i === 0 ? baseSlice + remainder : baseSlice;
      if (sliceAmt <= 0) continue;
      const dueMonth = toYYYYMM(now, i);
      const shouldInstantCredit = settings.payoutMode === 'INSTANT' && i === 0;

      let walletTxId: string | null = null;
      if (shouldInstantCredit) {
        const wallet = await tx.wallet.upsert({
          where: { customerId: referrerId },
          create: { customerId: referrerId, balance: sliceAmt },
          update: { balance: { increment: sliceAmt } },
        });
        const wTx = await tx.walletTransaction.create({
          data: {
            walletId: wallet.id,
            type: 'REFERRAL_SALARY',
            amount: sliceAmt,
            description: `${isFirstRecharge ? '1st Recharge' : 'Monthly Renewal'} Commission from ${vendor.shopName} (${request.planName})`,
            reference: request.id,
          },
        });
        walletTxId = wTx.id;
      }

      const row = await tx.referralCommission.create({
        data: {
          customerId: referrerId,
          vendorId: vendor.id,
          verificationRequestId: request.id,
          planName: request.planName,
          planAmount: planAmt,
          commissionPct: pct,
          commissionAmount: sliceAmt,
          installmentNo: i + 1,
          totalInstallments: installments,
          isFirstRecharge,
          dueMonth,
          status: shouldInstantCredit ? 'CREDITED' : 'SCHEDULED',
          creditedAt: shouldInstantCredit ? now : null,
          walletTransactionId: walletTxId,
        },
      });
      rows.push(row);
    }
    return rows;
  });

  if (settings.payoutMode === 'INSTANT') {
    const firstAmt = createdRows.find((r) => r.status === 'CREDITED')?.commissionAmount ?? totalCommission;
    sendNotification({
      customerId: referrerId,
      type: 'REFERRAL_COMMISSION_CREDITED',
      title: `💰 ₹${Number(firstAmt)} Commission Credited!`,
      body: `${vendor.shopName} recharged ${request.planName} (₹${planAmt}). Your referral commission is added to your Wallet!`,
      data: { vendorId: vendor.id, amount: Number(firstAmt) },
    }).catch(() => {});
  } else {
    sendNotification({
      customerId: referrerId,
      type: 'REFERRAL_SALARY_SCHEDULED',
      title: `💸 ₹${totalCommission} Added to Upcoming Salary!`,
      body: `${vendor.shopName} paid ₹${planAmt} (${request.planName}). ₹${totalCommission} (${installments > 1 ? `over ${installments} months` : 'this cycle'}) is scheduled for your Monthly Wallet Salary!`,
      data: { vendorId: vendor.id, amount: totalCommission },
    }).catch(() => {});
  }

  createAuditLog({
    actorType: 'SYSTEM',
    action: settings.payoutMode === 'INSTANT' ? 'REFERRAL_COMMISSION_CREDITED' : 'REFERRAL_SALARY_SCHEDULED',
    entityType: 'USER',
    entityId: referrerId,
    details: {
      vendorId: vendor.id,
      shopName: vendor.shopName,
      planName: request.planName,
      planAmount: planAmt,
      commissionPct: pct,
      totalCommission,
      bonusDaysAdded,
      installments,
    },
  }).catch(() => {});

  return { bonusDaysAdded, commissionTotal: totalCommission };
}

export async function runMonthlySalaryPayouts(options?: { includeCurrentMonth?: boolean }) {
  const now = new Date();
  const cutoffMonth = options?.includeCurrentMonth ? toYYYYMM(now, 0) : toYYYYMM(now, -1);

  const dueRows = await prisma.referralCommission.findMany({
    where: {
      status: 'SCHEDULED',
      dueMonth: { lte: cutoffMonth },
    },
    include: {
      vendor: { select: { shopName: true } },
    },
    orderBy: [{ dueMonth: 'asc' }, { createdAt: 'asc' }],
  });

  if (dueRows.length === 0) {
    return { creditedCustomers: 0, creditedRows: 0, totalDisbursed: 0, cutoffMonth };
  }

  const byCustomer = new Map<string, typeof dueRows>();
  for (const row of dueRows) {
    const list = byCustomer.get(row.customerId) ?? [];
    list.push(row);
    byCustomer.set(row.customerId, list);
  }

  let creditedCustomers = 0;
  let creditedRows = 0;
  let totalDisbursed = 0;

  for (const [customerId, rows] of byCustomer) {
    const sumAmount = rows.reduce((s, r) => s + Number(r.commissionAmount), 0);
    if (sumAmount <= 0) continue;

    const uniqueShops = Array.from(new Set(rows.map((r) => r.vendor.shopName)));
    const shopPreview =
      uniqueShops.length <= 2
        ? uniqueShops.join(' & ')
        : `${uniqueShops.slice(0, 2).join(', ')} +${uniqueShops.length - 2} more`;

    const updated = await prisma.$transaction(async (tx) => {
      // Re-verify still SCHEDULED inside transaction to prevent race double-payouts
      const stillScheduled = await tx.referralCommission.findMany({
        where: { id: { in: rows.map((r) => r.id) }, status: 'SCHEDULED' },
      });
      if (stillScheduled.length === 0) return null;

      const actualSum = stillScheduled.reduce((s, r) => s + Number(r.commissionAmount), 0);
      if (actualSum <= 0) return null;

      const wallet = await tx.wallet.upsert({
        where: { customerId },
        create: { customerId, balance: actualSum },
        update: { balance: { increment: actualSum } },
      });

      const wTx = await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: 'REFERRAL_SALARY',
          amount: actualSum,
          description: `Monthly Referral Salary (${uniqueShops.length} active shop${uniqueShops.length > 1 ? 's' : ''}: ${shopPreview})`,
          reference: `SALARY-${toYYYYMM(now, 0)}`,
        },
      });

      await tx.referralCommission.updateMany({
        where: { id: { in: stillScheduled.map((r) => r.id) } },
        data: {
          status: 'CREDITED',
          creditedAt: now,
          walletTransactionId: wTx.id,
        },
      });

      return { count: stillScheduled.length, actualSum };
    });

    if (updated) {
      creditedCustomers++;
      creditedRows += updated.count;
      totalDisbursed += updated.actualSum;

      sendNotification({
        customerId,
        type: 'MONTHLY_SALARY_CREDITED',
        title: `💰 Monthly Salary Credited: ₹${updated.actualSum}!`,
        body: `Your partner commission of ₹${updated.actualSum} from ${uniqueShops.length} active shop${uniqueShops.length > 1 ? 's' : ''} (${shopPreview}) has been automatically added to your Wallet!`,
        data: { amount: updated.actualSum, shopsCount: uniqueShops.length },
      }).catch(() => {});

      createAuditLog({
        actorType: 'SYSTEM',
        action: 'MONTHLY_SALARY_DISBURSED',
        entityType: 'USER',
        entityId: customerId,
        details: { amount: updated.actualSum, rowsCount: updated.count, shopsCount: uniqueShops.length },
      }).catch(() => {});
    }
  }

  return { creditedCustomers, creditedRows, totalDisbursed, cutoffMonth };
}

export async function onCustomerOrderDeliveredForVendorInvite(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      vendorId: true,
      customerId: true,
      status: true,
      customer: {
        select: {
          id: true,
          name: true,
          phone: true,
          referredByVendorId: true,
          vendorInviteRewarded: true,
        },
      },
    },
  });

  if (!order || order.status !== 'DELIVERED') return;
  const cust = order.customer;
  if (!cust?.referredByVendorId || cust.vendorInviteRewarded) return;
  if (order.vendorId !== cust.referredByVendorId) return;

  const settings = await getReferralSettings();
  if (!settings.enabled || settings.vendorCustomerRewardValue <= 0) return;

  const vendorId = cust.referredByVendorId;
  const rewardVal = settings.vendorCustomerRewardValue;
  const rewardType = settings.vendorCustomerRewardType;

  const rewarded = await prisma.$transaction(async (tx) => {
    const claim = await tx.customer.updateMany({
      where: { id: cust.id, vendorInviteRewarded: false },
      data: { vendorInviteRewarded: true },
    });
    if (claim.count === 0) return false;

    if (rewardType === 'WALLET_CASH') {
      const vw = await tx.vendorWallet.upsert({
        where: { vendorId },
        create: { vendorId, balance: rewardVal, totalEarned: rewardVal },
        update: { balance: { increment: rewardVal }, totalEarned: { increment: rewardVal } },
      });
      await tx.vendorWalletTransaction.create({
        data: {
          vendorId: vw.vendorId,
          type: 'CREDIT',
          amount: rewardVal,
          balanceAfter: Number(vw.balance),
          description: `Invited customer 1st order bonus (${order.orderNumber})`,
          reference: order.id,
        },
      });
    } else {
      const vendor = await tx.vendor.findUnique({
        where: { id: vendorId },
        select: { isVerified: true, premiumExpiresAt: true },
      });
      const baseDate =
        vendor?.isVerified && vendor.premiumExpiresAt && new Date(vendor.premiumExpiresAt) > new Date()
          ? new Date(vendor.premiumExpiresAt)
          : new Date();
      const newExpiry = new Date(baseDate.getTime() + rewardVal * 86400000);
      await tx.vendor.update({
        where: { id: vendorId },
        data: {
          isVerified: true,
          premiumExpiresAt: newExpiry,
        },
      });
      await cacheDelPattern('home:feed:*');
    }
    return true;
  });

  if (rewarded) {
    const custName = cust.name?.trim() || `Customer ••••${cust.phone.slice(-4)}`;
    const rewardText = rewardType === 'WALLET_CASH' ? `₹${rewardVal} added to your Vendor Wallet` : `+${rewardVal} extra Verified Plan days added`;
    sendNotification({
      vendorId,
      type: 'VENDOR_INVITE_REWARD',
      title: '🏆 Customer Invite Reward Earned!',
      body: `${custName} completed their 1st order (${order.orderNumber}). Reward: ${rewardText}!`,
      data: { orderId: order.id, customerId: cust.id },
    }).catch(() => {});
  }
}

export async function getVendorInviteDashboard(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: {
      id: true,
      shopName: true,
      code: true,
      slug: true,
      inviteOfferEnabled: true,
      inviteOfferTitle: true,
      inviteOfferDiscountType: true,
      inviteOfferDiscountVal: true,
      inviteOfferMinOrder: true,
      inviteCouponId: true,
    },
  });
  if (!vendor) throw new NotFoundError('Vendor not found');

  let inviteCode = vendor.code;
  if (!inviteCode) {
    inviteCode = `VND-${randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString(36).toUpperCase().slice(-2)}`;
    await prisma.vendor.update({ where: { id: vendorId }, data: { code: inviteCode } });
  }

  const [settings, invitedCustomers, coupon] = await Promise.all([
    getReferralSettings(),
    prisma.customer.findMany({
      where: { referredByVendorId: vendorId },
      select: {
        id: true,
        name: true,
        phone: true,
        vendorInviteRewarded: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
    }),
    vendor.inviteCouponId
      ? prisma.coupon.findUnique({
          where: { id: vendor.inviteCouponId },
          select: { id: true, code: true, usedCount: true, isActive: true },
        })
      : Promise.resolve(null),
  ]);

  const convertedCount = invitedCustomers.filter((c) => c.vendorInviteRewarded).length;

  return {
    inviteCode,
    shareUrl: `https://refer.alltimemarket.in/refer?ref=${inviteCode}`,
    shopName: vendor.shopName,
    offer: {
      enabled: vendor.inviteOfferEnabled,
      title: vendor.inviteOfferTitle || '',
      discountType: (vendor.inviteOfferDiscountType as 'FLAT' | 'PERCENT') || 'FLAT',
      discountVal: vendor.inviteOfferDiscountVal ? Number(vendor.inviteOfferDiscountVal) : 50,
      minOrder: vendor.inviteOfferMinOrder ? Number(vendor.inviteOfferMinOrder) : 299,
      couponCode: coupon?.code ?? `INVITE-${inviteCode.replace(/[^A-Z0-9]/g, '')}`,
      couponUsedCount: coupon?.usedCount ?? 0,
    },
    rewardInfo: {
      type: settings.vendorCustomerRewardType,
      value: settings.vendorCustomerRewardValue,
    },
    stats: {
      totalInvited: invitedCustomers.length,
      convertedCount,
    },
    invitedCustomers: invitedCustomers.map((c) => ({
      id: c.id,
      name: c.name || `Customer ••••${c.phone.slice(-4)}`,
      phoneMasked: `••••••${c.phone.slice(-4)}`,
      rewarded: c.vendorInviteRewarded,
      joinedAt: c.createdAt,
    })),
  };
}

export async function updateVendorInviteOffer(
  vendorId: string,
  payload: {
    enabled: boolean;
    title?: string;
    discountType?: 'FLAT' | 'PERCENT';
    discountVal?: number;
    minOrder?: number;
  },
) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: { id: true, shopName: true, code: true, inviteCouponId: true },
  });
  if (!vendor) throw new NotFoundError('Vendor not found');

  let inviteCode = vendor.code;
  if (!inviteCode) {
    inviteCode = `VND-${randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString(36).toUpperCase().slice(-2)}`;
  }

  const discountType = payload.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT';
  const discountVal = Math.max(1, Number(payload.discountVal ?? 50));
  if (discountType === 'PERCENT' && discountVal > 80) {
    throw new ValidationError('Percentage discount cannot exceed 80%');
  }
  const minOrder = Math.max(0, Number(payload.minOrder ?? 0));
  const title =
    payload.title?.trim() ||
    (discountType === 'PERCENT' ? `${discountVal}% OFF Welcome Offer` : `₹${discountVal} OFF Welcome Offer`);
  const couponCode = `INV-${inviteCode.replace(/[^A-Z0-9]/gi, '').toUpperCase()}`;

  await prisma.$transaction(async (tx) => {
    const couponData = {
      code: couponCode,
      description: `${vendor.shopName} Invite Offer: ${title}`,
      scope: 'VENDOR',
      vendorId,
      discountPct: discountType === 'PERCENT' ? discountVal : null,
      discountAmt: discountType === 'FLAT' ? discountVal : null,
      minOrder: minOrder > 0 ? minOrder : null,
      perUserLimit: 1,
      isActive: Boolean(payload.enabled),
    };

    let couponId = vendor.inviteCouponId;
    if (couponId) {
      await tx.coupon.update({ where: { id: couponId }, data: couponData });
    } else {
      const existingByCode = await tx.coupon.findUnique({ where: { code: couponCode } });
      if (existingByCode) {
        const up = await tx.coupon.update({ where: { id: existingByCode.id }, data: couponData });
        couponId = up.id;
      } else {
        const created = await tx.coupon.create({ data: couponData });
        couponId = created.id;
      }
    }

    await tx.vendor.update({
      where: { id: vendorId },
      data: {
        code: inviteCode,
        inviteOfferEnabled: Boolean(payload.enabled),
        inviteOfferTitle: title,
        inviteOfferDiscountType: discountType,
        inviteOfferDiscountVal: discountVal,
        inviteOfferMinOrder: minOrder,
        inviteCouponId: couponId,
      },
    });
  });

  return getVendorInviteDashboard(vendorId);
}

export async function requestWalletWithdrawal(
  customerId: string,
  payload: {
    amount: number;
    payoutMethod?: 'UPI' | 'BANK';
    upiId?: string;
    accountHolder?: string;
    bankName?: string;
    accountNumber?: string;
    ifscCode?: string;
  },
) {
  const settings = await getReferralSettings();
  const amount = Math.round(Number(payload.amount));
  const payoutMethod = payload.payoutMethod === 'BANK' ? 'BANK' : 'UPI';
  const upiId = payload.upiId?.trim() || null;
  const accountHolder = payload.accountHolder?.trim() || null;
  const bankName = payload.bankName?.trim() || null;
  const accountNumber = payload.accountNumber?.replace(/\s+/g, '') || null;
  const ifscCode = payload.ifscCode?.trim().toUpperCase() || null;

  if (!Number.isFinite(amount) || amount < settings.minWithdrawalAmount) {
    throw new ValidationError(`Minimum withdrawal amount is ₹${settings.minWithdrawalAmount}`);
  }

  if (payoutMethod === 'BANK') {
    if (!accountHolder) throw new ValidationError('Account holder name is required');
    if (!bankName) throw new ValidationError('Bank name is required');
    if (!accountNumber || !/^\d{9,18}$/.test(accountNumber)) {
      throw new ValidationError('Enter a valid 9 to 18 digit Bank Account Number');
    }
    if (!ifscCode || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscCode)) {
      throw new ValidationError('Enter a valid 11-character IFSC code (e.g. SBIN0001234)');
    }
  } else {
    if (!upiId || !/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(upiId)) {
      throw new ValidationError('Enter a valid UPI ID (e.g. name@okaxis)');
    }
  }

  const destinationLabel =
    payoutMethod === 'BANK'
      ? `${bankName} ••••${accountNumber!.slice(-4)} (${ifscCode})`
      : upiId!;

  const withdrawal = await prisma.$transaction(async (tx) => {
    const updated = await tx.wallet.updateMany({
      where: { customerId, balance: { gte: amount } },
      data: { balance: { decrement: amount } },
    });
    if (updated.count === 0) {
      throw new ValidationError('Insufficient wallet balance');
    }

    const wallet = await tx.wallet.findUnique({
      where: { customerId },
      select: { id: true },
    });
    if (!wallet) {
      throw new ValidationError('Insufficient wallet balance');
    }

    const reqRow = await tx.walletWithdrawalRequest.create({
      data: {
        customerId,
        amount,
        payoutMethod,
        upiId,
        accountHolder,
        bankName,
        accountNumber,
        ifscCode,
        status: 'PENDING',
      },
    });

    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: 'WITHDRAWAL',
        amount: -amount,
        description:
          payoutMethod === 'BANK'
            ? `Bank Withdrawal Request (${destinationLabel})`
            : `UPI Withdrawal Request (${upiId})`,
        reference: reqRow.id,
      },
    });

    return reqRow;
  });

  sendNotification({
    customerId,
    type: 'WITHDRAWAL_REQUESTED',
    title: '📤 Withdrawal Request Submitted',
    body: `Your request to withdraw ₹${amount} to ${destinationLabel} has been received and is pending approval.`,
    data: { withdrawalId: withdrawal.id, amount },
  }).catch(() => {});

  createAuditLog({
    actorType: 'CUSTOMER',
    actorId: customerId,
    action: 'WALLET_WITHDRAWAL_REQUESTED',
    entityType: 'USER',
    entityId: withdrawal.id,
    details: { customerId, amount, payoutMethod, upiId, bankName, ifscCode },
  }).catch(() => {});

  return { ...withdrawal, amount: Number(withdrawal.amount) };
}

export async function adminGetReferralOverview() {
  const settings = await getReferralSettings();
  const now = new Date();
  const currentMonth = toYYYYMM(now, 0);

  const [
    settingsRaw,
    totalReferredVendors,
    totalInvitedCustomers,
    commissions,
    withdrawals,
    topReferrersRaw,
  ] = await Promise.all([
    Promise.resolve(settings),
    prisma.vendor.count({ where: { referredByCustomerId: { not: null } } }),
    prisma.customer.count({ where: { referredByVendorId: { not: null } } }),
    prisma.referralCommission.findMany({
      include: {
        customer: { select: { id: true, name: true, phone: true, referralCode: true } },
        vendor: { select: { id: true, shopName: true, code: true } },
      },
      orderBy: [{ status: 'asc' }, { dueMonth: 'desc' }, { createdAt: 'desc' }],
      take: 100,
    }),
    prisma.walletWithdrawalRequest.findMany({
      include: {
        customer: { select: { id: true, name: true, phone: true, referralCode: true } },
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 100,
    }),
    prisma.referralCommission.groupBy({
      by: ['customerId'],
      _sum: { commissionAmount: true },
      _count: true,
    }),
  ]);

  let scheduledCurrentAndPast = 0;
  let totalScheduledAll = 0;
  let totalCreditedAll = 0;

  for (const c of commissions) {
    const amt = Number(c.commissionAmount);
    if (c.status === 'CREDITED') totalCreditedAll += amt;
    else if (c.status === 'SCHEDULED') {
      totalScheduledAll += amt;
      if (c.dueMonth <= currentMonth) scheduledCurrentAndPast += amt;
    }
  }

  return {
    settings: settingsRaw,
    stats: {
      totalReferredVendors,
      totalInvitedCustomers,
      scheduledDueNow: scheduledCurrentAndPast,
      totalScheduledAll,
      totalCreditedAll,
      pendingWithdrawalsCount: withdrawals.filter((w) => w.status === 'PENDING').length,
      activeReferrersCount: topReferrersRaw.length,
    },
    commissions: commissions.map((c) => ({
      ...c,
      planAmount: Number(c.planAmount),
      commissionPct: Number(c.commissionPct),
      commissionAmount: Number(c.commissionAmount),
    })),
    withdrawals: withdrawals.map((w) => ({
      ...w,
      amount: Number(w.amount),
    })),
  };
}

export async function adminApproveWithdrawal(id: string, adminId: string, data: { transactionRef?: string; adminRemarks?: string }) {
  const row = await prisma.walletWithdrawalRequest.findUnique({ where: { id } });
  if (!row) throw new NotFoundError('Withdrawal request not found');
  if (row.status !== 'PENDING') throw new ValidationError('Withdrawal request already reviewed');

  const updated = await prisma.walletWithdrawalRequest.update({
    where: { id },
    data: {
      status: 'APPROVED',
      transactionRef: data.transactionRef?.trim() || null,
      adminRemarks: data.adminRemarks?.trim() || null,
      reviewedBy: adminId,
      reviewedAt: new Date(),
    },
  });

  const dest =
    row.payoutMethod === 'BANK'
      ? `${row.bankName || 'Bank'} ••••${row.accountNumber ? row.accountNumber.slice(-4) : ''}`
      : row.upiId || 'UPI';

  sendNotification({
    customerId: row.customerId,
    type: 'WITHDRAWAL_APPROVED',
    title: `✅ Withdrawal Paid: ₹${Number(row.amount)}!`,
    body: `₹${Number(row.amount)} has been sent to ${dest}${data.transactionRef ? ` • Ref: ${data.transactionRef}` : ''}.`,
    data: { withdrawalId: row.id, amount: Number(row.amount) },
  }).catch(() => {});

  createAuditLog({
    actorType: 'SUPER_ADMIN',
    actorId: adminId,
    action: 'WALLET_WITHDRAWAL_APPROVED',
    entityType: 'USER',
    entityId: row.id,
    details: {
      customerId: row.customerId,
      amount: Number(row.amount),
      payoutMethod: row.payoutMethod,
      upiId: row.upiId,
      bankName: row.bankName,
      transactionRef: data.transactionRef,
    },
  }).catch(() => {});

  return { ...updated, amount: Number(updated.amount) };
}

export async function adminRejectWithdrawal(id: string, adminId: string, reason: string) {
  const row = await prisma.walletWithdrawalRequest.findUnique({ where: { id } });
  if (!row) throw new NotFoundError('Withdrawal request not found');
  if (row.status !== 'PENDING') throw new ValidationError('Withdrawal request already reviewed');

  const amount = Number(row.amount);

  const updated = await prisma.$transaction(async (tx) => {
    const reqUp = await tx.walletWithdrawalRequest.update({
      where: { id },
      data: {
        status: 'REJECTED',
        adminRemarks: reason?.trim() || 'Rejected by admin',
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
    });

    const wallet = await tx.wallet.upsert({
      where: { customerId: row.customerId },
      create: { customerId: row.customerId, balance: amount },
      update: { balance: { increment: amount } },
    });

    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: 'REFUND',
        amount,
        description: `Refund for rejected withdrawal (${reason?.trim() || 'Rejected'})`,
        reference: row.id,
      },
    });

    return reqUp;
  });

  sendNotification({
    customerId: row.customerId,
    type: 'WITHDRAWAL_REJECTED',
    title: '❌ Withdrawal Rejected & Refunded',
    body: `Your withdrawal of ₹${amount} was rejected (${reason || 'Check details'}). ₹${amount} has been refunded to your Wallet.`,
    data: { withdrawalId: row.id, amount },
  }).catch(() => {});

  createAuditLog({
    actorType: 'SUPER_ADMIN',
    actorId: adminId,
    action: 'WALLET_WITHDRAWAL_REJECTED',
    entityType: 'USER',
    entityId: row.id,
    details: { customerId: row.customerId, amount, reason },
  }).catch(() => {});

  return { ...updated, amount: Number(updated.amount) };
}

let salaryCronStarted = false;
export function startMonthlySalaryScheduler() {
  if (salaryCronStarted) return;
  salaryCronStarted = true;

  const checkAndRun = async () => {
    try {
      const settings = await getReferralSettings();
      if (!settings.enabled || settings.payoutMode !== 'MONTHLY_SALARY') return;
      const now = new Date();
      // Auto-disburse previous month's accrued salary once salaryDayOfMonth is reached
      if (now.getDate() >= settings.salaryDayOfMonth) {
        const res = await runMonthlySalaryPayouts({ includeCurrentMonth: false });
        if (res.creditedRows > 0) {
          console.log(`[ReferralSalaryCron] Disbursed ₹${res.totalDisbursed} across ${res.creditedCustomers} customers`);
        }
      }
    } catch (err) {
      console.error('[ReferralSalaryCron] Failed:', err);
    }
  };

  // Run shortly after startup (catch missed runs if server restarted on 1st) and every 6 hours
  setTimeout(checkAndRun, 15000);
  setInterval(checkAndRun, 6 * 60 * 60 * 1000);
}

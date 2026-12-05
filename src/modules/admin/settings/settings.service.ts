import { prisma } from '../../../lib/prisma.js';
import { env } from '../../../config/env.js';
import { getMaskedRazorpayKeyId, isRazorpayConfigured } from '../../../lib/razorpay.js';

const DEFAULT_SETTINGS: Record<string, unknown> = {
  platformName: 'All Time Market',
  platformTagline: 'Wholesale & Retail Local Marketplace',
  minOrderValue: 99,
  taxPercent: 5,
  platformFee: 5,
  settlementCommissionPct: 5,
  settlementGstPct: 18,
  deliveryFee: 0,
  isDeliveryKmBased: false,
  deliveryFeePerKm: 10,
  supportEmail: 'support@alltimemarket.in',
  supportPhone: '+91 79042 79123',
  supportWhatsApp: '+91 79042 79123',
  supportHours: 'Mon - Sat: 9:00 AM - 6:00 PM',
  supportAddress: '',
  featureFlags: { wallet: true, cod: false, vendorApprovalRequired: true },
  paymentConfig: {
    razorpayEnabled: true,
    codEnabled: false,
    onlineOnly: true,
    walletEnabled: true,
  },
  minAppVersion: '0.1.0',
  playStoreUrl: '',
  premiumSeller: {
    upiId: '',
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
  referralProgram: {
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
    programTitle: 'Refer & Earn Monthly Salary',
    programSubtitle: 'Invite shops & withdraw monthly income to UPI or Bank',
    heroEyebrow: 'PARTNER REFERRAL PROGRAM',
    heroTitle: 'Refer Shops & Earn Monthly Salary',
    badgeLabel: 'Earn ₹',
    introEyebrow: 'EASY TO EARN · 3 SIMPLE STEPS',
    introTitle: 'Earn Monthly Salary by Referring Shops',
    step1Text: 'Share your Partner Code with nearby shops & wholesalers.',
    step2Text: '',
    step3Text: 'Receive income directly in your Wallet & withdraw via UPI or Bank Transfer.',
  },
};

export async function getSettings() {
  const rows = await prisma.appSetting.findMany();
  const settings: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    settings[row.key] = row.value;
  }
  const pc = (settings.paymentConfig as Record<string, any>) || {};
  const onlineOnly = Boolean(pc.onlineOnly ?? (pc.codEnabled === false));
  settings.paymentConfig = {
    razorpayEnabled: Boolean(pc.razorpayEnabled ?? true),
    codEnabled: onlineOnly ? false : Boolean(pc.codEnabled ?? false),
    onlineOnly,
    walletEnabled: Boolean(pc.walletEnabled ?? true),
  };
  settings.razorpayEnvStatus = {
    configured: isRazorpayConfigured(),
    webhookConfigured: Boolean(env.RAZORPAY_WEBHOOK_SECRET?.trim()),
    maskedKeyId: getMaskedRazorpayKeyId(),
  };
  return settings;
}

export async function getPublicPaymentConfig() {
  const settings = await getSettings();
  const pc = (settings.paymentConfig as Record<string, any>) || {};
  const onlineOnly = Boolean(pc.onlineOnly ?? true);
  const codEnabled = onlineOnly ? false : Boolean(pc.codEnabled);
  const razorpayEnvReady = isRazorpayConfigured();
  return {
    onlineOnly,
    razorpayEnabled: Boolean(pc.razorpayEnabled ?? true) && razorpayEnvReady,
    razorpaySettingEnabled: Boolean(pc.razorpayEnabled ?? true),
    razorpayEnvConfigured: razorpayEnvReady,
    codEnabled,
    walletEnabled: Boolean(pc.walletEnabled ?? true),
  };
}

export async function getSettlementConfig() {
  const settings = await getSettings();
  const rawComm = Number(settings.settlementCommissionPct);
  const rawGst = Number(settings.settlementGstPct);
  const commissionPct = Number.isFinite(rawComm) ? Math.min(100, Math.max(0, rawComm)) : 5;
  const gstPct = Number.isFinite(rawGst) ? Math.min(100, Math.max(0, rawGst)) : 18;
  return { commissionPct, gstPct };
}

export async function getPublicAppConfig() {
  const settings = await getSettings();
  const str = (key: string, fallback = '') => {
    const val = settings[key];
    return typeof val === 'string' && val.trim() ? val.trim() : fallback;
  };
  const num = (key: string, fallback: number) => {
    const val = Number(settings[key]);
    return Number.isFinite(val) ? val : fallback;
  };
  const rpDefault = DEFAULT_SETTINGS.referralProgram as Record<string, any>;
  const rpRaw = (settings.referralProgram as Record<string, any>) || {};
  const psDefault = DEFAULT_SETTINGS.premiumSeller as Record<string, any>;
  const psRaw = (settings.premiumSeller as Record<string, any>) || {};
  const platformName = str('platformName', 'All Time Market');
  const settlement = await getSettlementConfig();

  return {
    platformName,
    platformTagline: str('platformTagline', String(DEFAULT_SETTINGS.platformTagline)),
    supportPhone: str('supportPhone'),
    supportEmail: str('supportEmail'),
    supportWhatsApp: str('supportWhatsApp'),
    supportHours: str('supportHours'),
    supportAddress: str('supportAddress'),
    minAppVersion: str('minAppVersion', '0.1.0'),
    playStoreUrl: str('playStoreUrl'),
    minOrderValue: Math.max(0, num('minOrderValue', 99)),
    taxPercent: Math.max(0, num('taxPercent', 5)),
    platformFee: Math.max(0, num('platformFee', 5)),
    settlementCommissionPct: settlement.commissionPct,
    settlementGstPct: settlement.gstPct,
    referralProgram: {
      enabled: rpRaw.enabled ?? rpDefault.enabled,
      payoutMode: rpRaw.payoutMode === 'INSTANT' ? 'INSTANT' : 'MONTHLY_SALARY',
      salaryDayOfMonth: Math.min(28, Math.max(1, Number(rpRaw.salaryDayOfMonth ?? rpDefault.salaryDayOfMonth))),
      firstRechargePct: Math.max(0, Number(rpRaw.firstRechargePct ?? rpDefault.firstRechargePct)),
      renewalPct: Math.max(0, Number(rpRaw.renewalPct ?? rpDefault.renewalPct)),
      recurringMaxMonths: Math.max(0, Number(rpRaw.recurringMaxMonths ?? rpDefault.recurringMaxMonths)),
      vendorBonusDays: Math.max(0, Number(rpRaw.vendorBonusDays ?? rpDefault.vendorBonusDays)),
      vendorCustomerRewardType: rpRaw.vendorCustomerRewardType === 'WALLET_CASH' ? 'WALLET_CASH' : 'BONUS_DAYS',
      vendorCustomerRewardValue: Math.max(0, Number(rpRaw.vendorCustomerRewardValue ?? rpDefault.vendorCustomerRewardValue)),
      minWithdrawalAmount: Math.max(50, Number(rpRaw.minWithdrawalAmount ?? rpDefault.minWithdrawalAmount)),
      programTitle: (typeof rpRaw.programTitle === 'string' && rpRaw.programTitle.trim()) || rpDefault.programTitle,
      programSubtitle: (typeof rpRaw.programSubtitle === 'string' && rpRaw.programSubtitle.trim()) || rpDefault.programSubtitle,
      heroEyebrow: (typeof rpRaw.heroEyebrow === 'string' && rpRaw.heroEyebrow.trim()) || rpDefault.heroEyebrow,
      heroTitle: (typeof rpRaw.heroTitle === 'string' && rpRaw.heroTitle.trim()) || rpDefault.heroTitle,
      badgeLabel: (typeof rpRaw.badgeLabel === 'string' && rpRaw.badgeLabel.trim()) || rpDefault.badgeLabel,
      introEyebrow: (typeof rpRaw.introEyebrow === 'string' && rpRaw.introEyebrow.trim()) || rpDefault.introEyebrow,
      introTitle: (typeof rpRaw.introTitle === 'string' && rpRaw.introTitle.trim()) || rpDefault.introTitle,
      step1Text: (typeof rpRaw.step1Text === 'string' && rpRaw.step1Text.trim()) || rpDefault.step1Text,
      step2Text: typeof rpRaw.step2Text === 'string' ? rpRaw.step2Text.trim() : '',
      step3Text: (typeof rpRaw.step3Text === 'string' && rpRaw.step3Text.trim()) || rpDefault.step3Text,
    },
    premiumSeller: {
      merchantName: (typeof psRaw.merchantName === 'string' && psRaw.merchantName.trim()) || platformName,
      guaranteeAmount: (typeof psRaw.guaranteeAmount === 'string' && psRaw.guaranteeAmount.trim()) || psDefault.guaranteeAmount,
      guaranteeText: (typeof psRaw.guaranteeText === 'string' && psRaw.guaranteeText.trim()) || psDefault.guaranteeText,
      offerText: (typeof psRaw.offerText === 'string' && psRaw.offerText.trim()) || psDefault.offerText,
    },
  };
}

export async function updateSettings(data: Record<string, unknown>) {
  const payload = { ...data };
  // Never persist Razorpay API keys/secrets in DB — always read from .env
  delete payload.razorpayEnvStatus;
  if (payload.paymentConfig && typeof payload.paymentConfig === 'object') {
    const pc = { ...(payload.paymentConfig as Record<string, unknown>) };
    delete pc.razorpayKeyId;
    delete pc.razorpayKeySecret;
    delete pc.webhookSecret;
    const onlineOnly = Boolean(pc.onlineOnly);
    const codEnabled = onlineOnly ? false : Boolean(pc.codEnabled);
    pc.codEnabled = codEnabled;
    payload.paymentConfig = pc;

    const existingFlags = (payload.featureFlags as Record<string, unknown>) || {};
    payload.featureFlags = { ...existingFlags, cod: codEnabled };
  }

  for (const [key, value] of Object.entries(payload)) {
    await prisma.appSetting.upsert({
      where: { key },
      create: { key, value: value as object },
      update: { value: value as object },
    });
  }
  return getSettings();
}

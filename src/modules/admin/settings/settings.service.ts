import { prisma } from '../../../lib/prisma.js';
import { env } from '../../../config/env.js';
import { getMaskedRazorpayKeyId, isRazorpayConfigured } from '../../../lib/razorpay.js';

const DEFAULT_SETTINGS: Record<string, unknown> = {
  minOrderValue: 99,
  taxPercent: 5,
  platformFee: 5,
  settlementCommissionPct: 5,
  settlementGstPct: 18,
  deliveryFee: 0,
  isDeliveryKmBased: false,
  deliveryFeePerKm: 10,
  supportEmail: '',
  supportPhone: '',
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

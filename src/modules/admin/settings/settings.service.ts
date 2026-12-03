import { prisma } from '../../../lib/prisma.js';

const DEFAULT_SETTINGS: Record<string, unknown> = {
  minOrderValue: 99,
  taxPercent: 5,
  platformFee: 5,
  deliveryFee: 0,
  isDeliveryKmBased: false,
  deliveryFeePerKm: 10,
  supportEmail: '',
  supportPhone: '',
  featureFlags: { wallet: false, cod: true, vendorApprovalRequired: true },
  minAppVersion: '0.1.0',
  playStoreUrl: '',
  premiumSeller: {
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
  return settings;
}

export async function updateSettings(data: Record<string, unknown>) {
  for (const [key, value] of Object.entries(data)) {
    await prisma.appSetting.upsert({
      where: { key },
      create: { key, value: value as object },
      update: { value: value as object },
    });
  }
  return getSettings();
}

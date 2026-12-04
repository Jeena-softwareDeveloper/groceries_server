import crypto from 'crypto';
import { env } from '../config/env.js';
import { AppError, ValidationError } from '../utils/errors.js';

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';

export interface RazorpayPaymentLinkResponse {
  id: string;
  amount: number; // in paise
  amount_paid: number; // in paise
  currency: string;
  status: 'created' | 'partially_paid' | 'paid' | 'expired' | 'cancelled' | string;
  short_url: string;
  reference_id?: string;
  description?: string;
  expire_by?: number;
  order_id?: string | null;
  notes?: Record<string, string>;
  payments?: Array<{
    payment_id?: string;
    status?: string;
    amount?: number;
    method?: string;
  }>;
}

export interface RazorpayOrderResponse {
  id: string;
  amount: number; // paise
  currency: string;
  receipt?: string;
  status: string;
  notes?: Record<string, string>;
}

export function isRazorpayConfigured(): boolean {
  return Boolean(env.RAZORPAY_KEY_ID?.trim() && env.RAZORPAY_KEY_SECRET?.trim());
}

export function getPublicRazorpayKeyId(): string {
  const key = env.RAZORPAY_KEY_ID?.trim();
  if (!key) {
    throw new AppError(
      'PAYMENT_GATEWAY_NOT_CONFIGURED',
      'Razorpay Key ID is not configured in server .env',
      503,
    );
  }
  return key;
}

export function getMaskedRazorpayKeyId(): string | null {
  const key = env.RAZORPAY_KEY_ID?.trim();
  if (!key) return null;
  if (key.length <= 12) return `${key.slice(0, 4)}••••`;
  return `${key.slice(0, 9)}••••${key.slice(-4)}`;
}

function getRazorpayAuthHeader(): string {
  if (!env.RAZORPAY_KEY_ID?.trim() || !env.RAZORPAY_KEY_SECRET?.trim()) {
    throw new AppError(
      'PAYMENT_GATEWAY_NOT_CONFIGURED',
      'Razorpay API credentials are not configured in server .env',
      503,
    );
  }
  const token = Buffer.from(`${env.RAZORPAY_KEY_ID.trim()}:${env.RAZORPAY_KEY_SECRET.trim()}`).toString('base64');
  return `Basic ${token}`;
}

async function razorpayRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${RAZORPAY_API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: getRazorpayAuthHeader(),
      ...(init.headers as Record<string, string> | undefined),
    },
  });

  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }

  if (!response.ok) {
    const message =
      data?.error?.description ||
      data?.error?.reason ||
      data?.message ||
      `Razorpay gateway error (${response.status})`;
    throw new AppError(
      'RAZORPAY_API_ERROR',
      message,
      response.status >= 400 && response.status < 500 ? 400 : 502,
    );
  }

  return data as T;
}

export function getRazorpayCallbackUrl(): string | undefined {
  try {
    const parsed = new URL(env.IMAGE_BASE_URL);
    if (parsed.protocol === 'https:') {
      return `${parsed.origin}/api/v1/webhooks/razorpay-callback`;
    }
  } catch {
    // Ignore malformed IMAGE_BASE_URL
  }
  return undefined;
}

export async function createRazorpayPaymentLink(payload: {
  referenceId: string;
  amount: number; // in INR
  purpose: string;
  customerPhone: string;
  customerEmail?: string;
  customerName: string;
  notes: Record<string, string>;
  expireMinutes?: number;
  callbackUrl?: string;
}): Promise<RazorpayPaymentLinkResponse> {
  if (!Number.isFinite(payload.amount) || payload.amount <= 0) {
    throw new ValidationError('Invalid payment amount');
  }

  const amountPaise = Math.round(payload.amount * 100);
  if (amountPaise < 100) {
    throw new ValidationError('Minimum online payment amount is ₹1');
  }

  const digits = (payload.customerPhone || '').replace(/\D/g, '').slice(-10);
  const contact = digits.length === 10 ? `+91${digits}` : undefined;
  const expireBy = Math.floor(Date.now() / 1000) + (payload.expireMinutes ?? 30) * 60;

  const body: Record<string, unknown> = {
    amount: amountPaise,
    currency: 'INR',
    accept_partial: false,
    reference_id: payload.referenceId.slice(0, 40),
    description: payload.purpose.slice(0, 255),
    customer: {
      name: (payload.customerName || 'All Time Market User').slice(0, 80),
      ...(contact ? { contact } : {}),
      ...(payload.customerEmail && payload.customerEmail.includes('@')
        ? { email: payload.customerEmail }
        : {}),
    },
    notify: {
      sms: false,
      email: false,
    },
    notes: payload.notes,
    expire_by: expireBy,
  };

  const cbUrl = payload.callbackUrl ?? getRazorpayCallbackUrl();
  if (cbUrl) {
    body.callback_url = cbUrl;
    body.callback_method = 'get';
  }

  return razorpayRequest<RazorpayPaymentLinkResponse>('/payment_links', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function getRazorpayPaymentLink(linkId: string): Promise<RazorpayPaymentLinkResponse> {
  const clean = (linkId || '').trim();
  if (!clean) {
    throw new ValidationError('Razorpay payment link ID is required');
  }
  return razorpayRequest<RazorpayPaymentLinkResponse>(`/payment_links/${encodeURIComponent(clean)}`, {
    method: 'GET',
  });
}

export function verifyRazorpayPaymentSignature(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}): boolean {
  const secret = env.RAZORPAY_KEY_SECRET?.trim();
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = params;
  if (!secret || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return false;
  }
  const computed = crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId.trim()}|${razorpayPaymentId.trim()}`)
    .digest('hex');

  const sigBuf = Buffer.from(razorpaySignature.trim());
  const compBuf = Buffer.from(computed);
  if (sigBuf.length !== compBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(sigBuf, compBuf);
}

export async function createRazorpayOrder(payload: {
  amount: number; // in INR
  receipt: string;
  notes?: Record<string, string>;
}): Promise<RazorpayOrderResponse> {
  if (!Number.isFinite(payload.amount) || payload.amount <= 0) {
    throw new ValidationError('Invalid payment amount');
  }
  const amountPaise = Math.round(payload.amount * 100);
  if (amountPaise < 100) {
    throw new ValidationError('Minimum online payment amount is ₹1');
  }
  return razorpayRequest<RazorpayOrderResponse>('/orders', {
    method: 'POST',
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt: payload.receipt.slice(0, 40),
      ...(payload.notes ? { notes: payload.notes } : {}),
    }),
  });
}

export async function getRazorpayOrder(orderId: string): Promise<RazorpayOrderResponse> {
  const clean = (orderId || '').trim();
  if (!clean) {
    throw new ValidationError('Razorpay order ID is required');
  }
  return razorpayRequest<RazorpayOrderResponse>(`/orders/${encodeURIComponent(clean)}`, {
    method: 'GET',
  });
}

export function verifyRazorpayWebhookSignature(
  signatureHeader: string | undefined,
  rawBody: string | undefined,
): boolean {
  const secret = env.RAZORPAY_WEBHOOK_SECRET?.trim() || env.RAZORPAY_KEY_SECRET?.trim();
  if (!secret || !signatureHeader || !rawBody) {
    return false;
  }

  const computed = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const sigBuf = Buffer.from(signatureHeader.trim());
  const compBuf = Buffer.from(computed);
  if (sigBuf.length !== compBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(sigBuf, compBuf);
}

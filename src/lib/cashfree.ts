import crypto from 'crypto';
import { env } from '../config/env.js';
import { AppError, ValidationError } from '../utils/errors.js';

const CASHFREE_API_VERSION = '2025-01-01';

export interface CashfreePaymentLinkResponse {
  cf_link_id: number;
  link_id: string;
  link_status: 'ACTIVE' | 'PAID' | 'PARTIALLY_PAID' | 'EXPIRED' | 'CANCELLED' | string;
  link_currency: string;
  link_amount: number;
  link_amount_paid: number;
  link_purpose: string;
  link_url: string;
  link_notes?: Record<string, string>;
  link_created_at?: string;
  link_expiry_time?: string;
}

export function isCashfreeConfigured(): boolean {
  return Boolean(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);
}

function getCashfreeBaseUrl(): string {
  return env.CASHFREE_ENV === 'sandbox'
    ? 'https://sandbox.cashfree.com/pg'
    : 'https://api.cashfree.com/pg';
}

function getCashfreeHeaders(): Record<string, string> {
  if (!env.CASHFREE_APP_ID || !env.CASHFREE_SECRET_KEY) {
    throw new AppError(
      'PAYMENT_GATEWAY_NOT_CONFIGURED',
      'Cashfree payment gateway credentials are not configured on the server',
      503,
    );
  }
  return {
    'Content-Type': 'application/json',
    'x-api-version': CASHFREE_API_VERSION,
    'x-client-id': env.CASHFREE_APP_ID,
    'x-client-secret': env.CASHFREE_SECRET_KEY,
  };
}

async function cashfreeRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${getCashfreeBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...getCashfreeHeaders(),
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
    const message = data?.message || `Cashfree gateway error (${response.status})`;
    throw new AppError('CASHFREE_API_ERROR', message, response.status >= 400 && response.status < 500 ? 400 : 502);
  }

  return data as T;
}

export async function createCashfreePaymentLink(payload: {
  linkId: string;
  amount: number;
  purpose: string;
  customerPhone: string;
  customerEmail: string;
  customerName: string;
  notes: Record<string, string>;
  expiryIso: string;
  notifyUrl?: string;
}): Promise<CashfreePaymentLinkResponse> {
  if (!Number.isFinite(payload.amount) || payload.amount <= 0) {
    throw new ValidationError('Invalid payment amount');
  }

  const body: Record<string, unknown> = {
    link_id: payload.linkId,
    link_amount: Number(payload.amount.toFixed(2)),
    link_currency: 'INR',
    link_purpose: payload.purpose,
    customer_details: {
      customer_phone: payload.customerPhone,
      customer_email: payload.customerEmail,
      customer_name: payload.customerName,
    },
    link_partial_payments: false,
    link_expiry_time: payload.expiryIso,
    link_notes: payload.notes,
    link_notify: {
      send_sms: false,
      send_email: false,
    },
  };

  if (payload.notifyUrl) {
    body.link_meta = { notify_url: payload.notifyUrl };
  }

  return cashfreeRequest<CashfreePaymentLinkResponse>('/links', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function getCashfreePaymentLink(linkId: string): Promise<CashfreePaymentLinkResponse> {
  if (!linkId || !linkId.trim()) {
    throw new ValidationError('Payment link ID is required');
  }
  return cashfreeRequest<CashfreePaymentLinkResponse>(`/links/${encodeURIComponent(linkId.trim())}`, {
    method: 'GET',
  });
}

export function verifyCashfreeWebhookSignature(
  signatureHeader: string | undefined,
  timestampHeader: string | undefined,
  rawBody: string | undefined,
): boolean {
  if (!env.CASHFREE_SECRET_KEY || !signatureHeader || !timestampHeader || !rawBody) {
    return false;
  }

  const computed = crypto
    .createHmac('sha256', env.CASHFREE_SECRET_KEY)
    .update(`${timestampHeader}${rawBody}`)
    .digest('base64');

  const sigBuf = Buffer.from(signatureHeader);
  const compBuf = Buffer.from(computed);
  if (sigBuf.length !== compBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(sigBuf, compBuf);
}

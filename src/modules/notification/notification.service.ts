import crypto from 'crypto';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';

export interface NotificationPayload {
  customerId?: string;
  vendorId?: string;
  type: string;
  title: string;
  body: string;
  data?: Record<string, any>;
  channels?: Array<'IN_APP' | 'EMAIL' | 'WHATSAPP' | 'PUSH'>;
}

interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

let cachedServiceAccount: FirebaseServiceAccount | null | undefined;
let cachedAccessToken: { token: string; expiresAt: number } | null = null;

function getFirebaseServiceAccount(): FirebaseServiceAccount | null {
  if (cachedServiceAccount !== undefined) return cachedServiceAccount;
  const b64 = env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  if (!b64) {
    cachedServiceAccount = null;
    return null;
  }
  try {
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as FirebaseServiceAccount;
    if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
      cachedServiceAccount = null;
      return null;
    }
    cachedServiceAccount = parsed;
    return parsed;
  } catch (err) {
    console.error('[FCM] Failed to parse FIREBASE_SERVICE_ACCOUNT_BASE64:', err);
    cachedServiceAccount = null;
    return null;
  }
}

async function getFirebaseAccessToken(): Promise<{ accessToken: string; projectId: string } | null> {
  const sa = getFirebaseServiceAccount();
  if (!sa) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && cachedAccessToken.expiresAt > now + 60) {
    return { accessToken: cachedAccessToken.token, projectId: sa.project_id };
  }

  try {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claim = Buffer.from(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      }),
    ).toString('base64url');

    const signature = crypto
      .createSign('RSA-SHA256')
      .update(`${header}.${claim}`)
      .sign(sa.private_key, 'base64url');

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claim}.${signature}`,
      }),
    });

    const json = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !json.access_token) {
      console.error('[FCM] Failed to obtain OAuth2 token:', json);
      return null;
    }

    cachedAccessToken = {
      token: json.access_token,
      expiresAt: now + (json.expires_in ?? 3500),
    };
    return { accessToken: cachedAccessToken.token, projectId: sa.project_id };
  } catch (err) {
    console.error('[FCM] OAuth2 token exchange error:', err);
    return null;
  }
}

function isExpoPushToken(token: string) {
  return token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken[');
}

function stringifyFcmData(data?: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data) return out;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

/**
 * Dispatches push notifications directly via Firebase Cloud Messaging HTTP v1 API
 */
export async function sendFcmPushNotifications(
  fcmTokens: string[],
  title: string,
  body: string,
  data?: Record<string, any>,
) {
  const unique = [...new Set(fcmTokens.filter((t) => typeof t === 'string' && t.trim().length > 0 && !isExpoPushToken(t)))];
  if (unique.length === 0) return [];

  const auth = await getFirebaseAccessToken();
  if (!auth) {
    console.warn('[FCM] Skipping direct FCM send — Firebase credentials not available');
    return [];
  }

  const stringData = stringifyFcmData(data);
  const endpoint = `https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`;

  const results = await Promise.all(
    unique.map(async (token) => {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${auth.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token,
              notification: {
                title,
                body,
              },
              data: stringData,
              android: {
                priority: 'HIGH',
                notification: {
                  title,
                  body,
                  channel_id: 'default',
                  sound: 'default',
                  default_vibrate_timings: true,
                  notification_priority: 'PRIORITY_MAX',
                  visibility: 'PUBLIC',
                },
              },
              apns: {
                headers: { 'apns-priority': '10' },
                payload: {
                  aps: {
                    alert: { title, body },
                    sound: 'default',
                  },
                },
              },
            },
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          console.error('[FCM] Send failed for token:', token.slice(0, 16) + '...', JSON.stringify(json));
        } else {
          console.log('[FCM] Sent successfully:', (json as any).name);
        }
        return json;
      } catch (err) {
        console.error('[FCM] Network error sending push:', err);
        return null;
      }
    }),
  );

  return results;
}

/**
 * Dispatches push notifications to Expo Push Service and/or direct FCM HTTP v1
 */
export async function sendExpoPushNotifications(
  tokens: string[],
  title: string,
  body: string,
  data?: Record<string, any>,
) {
  const validTokens = [...new Set(tokens.filter((t) => typeof t === 'string' && t.trim().length > 0))];
  if (validTokens.length === 0) return;

  const expoTokens = validTokens.filter(isExpoPushToken);
  const fcmTokens = validTokens.filter((t) => !isExpoPushToken(t));

  if (fcmTokens.length > 0) {
    await sendFcmPushNotifications(fcmTokens, title, body, data);
  }

  if (expoTokens.length === 0) return;

  const messages = expoTokens.map((token) => ({
    to: token,
    sound: 'default',
    title,
    body,
    data: data || {},
    priority: 'high',
    channelId: 'default',
  }));

  try {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(messages),
    });
    const result = await res.json();
    console.log(`[Push Notification] Expo dispatched to ${expoTokens.length} device(s):`, JSON.stringify(result));
    return result;
  } catch (err) {
    console.error('[Push Notification] Failed to send via Expo:', err);
  }
}

export async function dispatchPushToRecipients(
  targets: Array<{ pushToken?: string | null; fcmToken?: string | null }>,
  title: string,
  body: string,
  data?: Record<string, any>,
) {
  const hasFcmService = Boolean(getFirebaseServiceAccount());
  const directFcmTokens: string[] = [];
  const expoFallbackTokens: string[] = [];

  for (const t of targets) {
    if (hasFcmService && t.fcmToken && t.fcmToken.trim().length > 0 && !isExpoPushToken(t.fcmToken)) {
      directFcmTokens.push(t.fcmToken.trim());
    } else if (t.pushToken && t.pushToken.trim().length > 0) {
      if (isExpoPushToken(t.pushToken.trim())) {
        expoFallbackTokens.push(t.pushToken.trim());
      } else if (hasFcmService) {
        directFcmTokens.push(t.pushToken.trim());
      }
    }
  }

  if (directFcmTokens.length > 0) {
    await sendFcmPushNotifications(directFcmTokens, title, body, data);
  }
  if (expoFallbackTokens.length > 0) {
    await sendExpoPushNotifications(expoFallbackTokens, title, body, data);
  }

  return directFcmTokens.length + expoFallbackTokens.length;
}

export async function sendNotification(payload: NotificationPayload) {
  const { customerId, vendorId, type, title, body, data } = payload;

  // 1. Create In-App Notification entry in DB
  const notif = await prisma.notification.create({
    data: {
      customerId: customerId || null,
      vendorId: vendorId || null,
      type,
      title,
      body,
      data: data ? (data as any) : null,
      isRead: false,
    },
  });

  // 2. Multi-channel dispatching
  const channels = payload.channels || ['IN_APP', 'PUSH'];

  if (channels.includes('PUSH')) {
    const targets: Array<{ pushToken?: string | null; fcmToken?: string | null }> = [];

    if (customerId) {
      const customer = await prisma.customer.findUnique({
        where: { id: customerId },
        select: { pushToken: true, fcmToken: true },
      });
      if (customer) targets.push(customer);

      const deviceLocations = await prisma.deviceLocation.findMany({
        where: { customerId, OR: [{ pushToken: { not: null } }, { fcmToken: { not: null } }] },
        select: { pushToken: true, fcmToken: true },
      });
      targets.push(...deviceLocations);
    }

    if (vendorId) {
      const vendor = await prisma.vendor.findUnique({
        where: { id: vendorId },
        select: { pushToken: true, fcmToken: true },
      });
      if (vendor) targets.push(vendor);
    }

    const pushPayloadData = {
      notificationId: notif.id,
      type,
      ...(data || {}),
    };

    const dispatchedCount = await dispatchPushToRecipients(targets, title, body, pushPayloadData);
    if (dispatchedCount === 0) {
      console.log(
        `[Notification Engine - PUSH] No registered push tokens for ${customerId ? 'Customer ' + customerId : 'Vendor ' + vendorId}`,
      );
    }
  }

  if (channels.includes('EMAIL')) {
    console.log(`[Notification Engine - EMAIL] Sent: "${title}" - ${body}`);
  }
  if (channels.includes('WHATSAPP')) {
    console.log(`[Notification Engine - WHATSAPP] Sent: "${title}" - ${body}`);
  }

  return notif;
}

// ─── Preset Multi-Party Workflow Triggers ───────────────────────────────────

export async function notifyVendorProductSubmitted(vendorId: string, productName: string) {
  await sendNotification({
    vendorId,
    type: 'PRODUCT_SUBMITTED',
    title: '📦 Product Submitted for Approval',
    body: `Your product "${productName}" has been submitted and is currently in review by Super Admin.`,
  });
}

export async function notifyVendorProductApproved(vendorId: string, productName: string) {
  await sendNotification({
    vendorId,
    type: 'PRODUCT_APPROVED',
    title: '✅ Product Approved',
    body: `Congratulations! Your product "${productName}" has been approved and is now live for customers.`,
  });
}

export async function notifyVendorProductRejected(vendorId: string, productName: string, reason: string) {
  await sendNotification({
    vendorId,
    type: 'PRODUCT_REJECTED',
    title: '❌ Product Rejected',
    body: `Your product "${productName}" was not approved. Reason: ${reason}`,
  });
}

export async function notifyNewOrderPlaced(order: any) {
  // 1. Notify Customer
  await sendNotification({
    customerId: order.customerId,
    type: 'ORDER_PLACED',
    title: '🎉 Order Placed Successfully!',
    body: `Your order #${order.orderNumber} for ₹${Number(order.grandTotal).toFixed(0)} has been placed. We will notify you once confirmed.`,
    data: { orderId: order.id, orderNumber: order.orderNumber },
  });

  // 2. Notify Vendor
  await sendNotification({
    vendorId: order.vendorId,
    type: 'NEW_ORDER',
    title: '🔔 New Order Received!',
    body: `You received a new order #${order.orderNumber} for ₹${Number(order.grandTotal).toFixed(0)}. Please accept and pack it.`,
    data: { orderId: order.id, orderNumber: order.orderNumber },
  });
}

export async function notifyOrderStatusChanged(order: any, newStatus: string) {
  const statusConfig: Record<string, { title: string; message: string }> = {
    CONFIRMED: {
      title: '✅ Order Confirmed!',
      message: `The store has confirmed your order #${order.orderNumber}. It is now being processed.`,
    },
    PACKED: {
      title: '📦 Order Packed!',
      message: `Your order #${order.orderNumber} has been packed and is ready for pickup/delivery.`,
    },
    OUT_FOR_DELIVERY: {
      title: '🚀 Out for Delivery!',
      message: `Your order #${order.orderNumber} is on the way to your delivery address!`,
    },
    DELIVERED: {
      title: '🎉 Order Delivered!',
      message: `Your order #${order.orderNumber} has been delivered. Thank you for shopping with us!`,
    },
    CANCELLED: {
      title: '❌ Order Cancelled',
      message: `Your order #${order.orderNumber} has been cancelled.`,
    },
    RETURNED: {
      title: '↩️ Order Returned',
      message: `Your order #${order.orderNumber} return has been processed.`,
    },
  };

  const config = statusConfig[newStatus] || {
    title: `Order #${order.orderNumber} Update`,
    message: `Your order status has been updated to ${newStatus}.`,
  };

  // Notify Customer
  await sendNotification({
    customerId: order.customerId,
    type: `ORDER_${newStatus}`,
    title: config.title,
    body: config.message,
    data: { orderId: order.id, orderNumber: order.orderNumber, status: newStatus },
  });
}

export async function notifySettlementGenerated(settlement: any) {
  await sendNotification({
    vendorId: settlement.vendorId,
    type: 'SETTLEMENT_GENERATED',
    title: '💰 Weekly Settlement Generated',
    body: `Settlement #${settlement.settlementNo} for ₹${settlement.netAmount} has been generated and queued for payout.`,
    data: { settlementId: settlement.id },
  });
}

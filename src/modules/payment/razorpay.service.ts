import { randomBytes } from 'crypto';
import { prisma } from '../../lib/prisma.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import {
  createRazorpayPaymentLink,
  getRazorpayPaymentLink,
  isRazorpayConfigured,
} from '../../lib/razorpay.js';
import { getPublicPaymentConfig } from '../admin/settings/settings.service.js';
import {
  finalizeOrderPostCommit,
  fulfillOrdersInTransaction,
  validateAndPrepareCartCheckout,
  type PreparedVendorGroup,
} from '../customer/customer.service.js';
import { sendNotification } from '../notification/notification.service.js';

const inFlightCustomerVerifications = new Map<string, Promise<any>>();

interface PendingSnapshot {
  vendorGroups: PreparedVendorGroup[];
  couponRecord: { id: string; code: string } | null;
}

export async function createCustomerRazorpayLink(
  customerId: string,
  payload: { addressId: string; couponCode?: string },
) {
  const paymentCfg = await getPublicPaymentConfig();
  if (!paymentCfg.razorpaySettingEnabled) {
    throw new ValidationError('Online payment via Razorpay is currently disabled by admin.');
  }
  if (!isRazorpayConfigured()) {
    throw new ValidationError('Razorpay credentials are not configured on the server (.env).');
  }

  const [customer, prepared] = await Promise.all([
    prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, name: true, phone: true, email: true },
    }),
    validateAndPrepareCartCheckout(customerId, payload.addressId, payload.couponCode),
  ]);
  if (!customer) throw new NotFoundError('Customer not found');

  const snapshot: PendingSnapshot = {
    vendorGroups: prepared.vendorGroups,
    couponRecord: prepared.couponRecord,
  };

  const pending = await prisma.pendingCheckout.create({
    data: {
      customerId,
      addressId: payload.addressId,
      couponCode: prepared.couponRecord?.code ?? payload.couponCode ?? null,
      subtotal: prepared.summary.subtotal,
      discount: prepared.summary.discount,
      deliveryCharge: prepared.summary.deliveryCharge,
      tax: prepared.summary.tax,
      grandTotal: prepared.summary.grandTotal,
      itemsJson: snapshot as any,
      status: 'PENDING',
    },
  });

  const itemCount = prepared.vendorGroups.reduce((sum, g) => sum + g.items.length, 0);
  const rzpLink = await createRazorpayPaymentLink({
    referenceId: pending.id,
    amount: prepared.summary.grandTotal,
    purpose: `All Time Market Order (${itemCount} item${itemCount > 1 ? 's' : ''})`,
    customerPhone: customer.phone,
    customerEmail: customer.email ?? undefined,
    customerName: customer.name || 'All Time Market Customer',
    notes: {
      kind: 'CUSTOMER_ORDER',
      pendingCheckoutId: pending.id,
      customerId,
    },
    expireMinutes: 30,
  });

  await prisma.pendingCheckout.update({
    where: { id: pending.id },
    data: {
      razorpayLinkId: rzpLink.id,
      razorpayOrderId: rzpLink.order_id ?? null,
    },
  });

  return {
    pendingCheckoutId: pending.id,
    linkId: rzpLink.id,
    linkUrl: rzpLink.short_url,
    amount: prepared.summary.grandTotal,
    status: rzpLink.status,
    expiresAt: rzpLink.expire_by ? new Date(rzpLink.expire_by * 1000).toISOString() : null,
  };
}

export async function verifyCustomerRazorpayLink(
  expectedCustomerId: string | undefined,
  linkIdOrPendingId: string,
) {
  const cleanKey = (linkIdOrPendingId || '').trim();
  if (!cleanKey) {
    throw new ValidationError('Payment link ID is required');
  }

  const existingPromise = inFlightCustomerVerifications.get(cleanKey);
  if (existingPromise) {
    return existingPromise;
  }

  const task = (async () => {
    const pending = await prisma.pendingCheckout.findFirst({
      where: {
        OR: [{ razorpayLinkId: cleanKey }, { id: cleanKey }],
      },
    });
    if (!pending) {
      throw new NotFoundError('Pending checkout session not found');
    }
    if (expectedCustomerId && pending.customerId !== expectedCustomerId) {
      throw new ForbiddenError('This payment session does not belong to your account');
    }

    if (pending.status === 'PAID' && pending.paymentId) {
      const orders = await prisma.order.findMany({
        where: { paymentId: pending.paymentId },
        include: { items: true, vendor: { select: { shopName: true } } },
      });
      return {
        verified: true,
        alreadyProcessed: true,
        status: 'PAID',
        linkId: pending.razorpayLinkId,
        orders,
      };
    }

    if (!pending.razorpayLinkId) {
      throw new ValidationError('Razorpay link ID missing for checkout session');
    }

    const rzpLink = await getRazorpayPaymentLink(pending.razorpayLinkId);
    const amountPaidPaise = Number(rzpLink.amount_paid || 0);
    const expectedPaise = Number(rzpLink.amount || 0);

    if (rzpLink.status !== 'paid' || amountPaidPaise < expectedPaise) {
      if (rzpLink.status === 'expired' || rzpLink.status === 'cancelled') {
        await prisma.pendingCheckout.update({
          where: { id: pending.id },
          data: { status: rzpLink.status.toUpperCase() },
        });
      }
      return {
        verified: false,
        alreadyProcessed: false,
        status: rzpLink.status.toUpperCase(),
        linkId: rzpLink.id,
        linkUrl: rzpLink.short_url,
      };
    }

    const capturedPay =
      rzpLink.payments?.find((p) => p.status === 'captured') || rzpLink.payments?.[0];
    const razorpayPayId = capturedPay?.payment_id || rzpLink.id;
    const paymentRef = `rzp_${randomBytes(6).toString('hex')}`;
    const snapshot = pending.itemsJson as unknown as PendingSnapshot;

    const txResult = await prisma.$transaction(async (tx) => {
      const fresh = await tx.pendingCheckout.findUnique({ where: { id: pending.id } });
      if (!fresh) throw new NotFoundError('Checkout session missing');
      if (fresh.status === 'PAID' && fresh.paymentId) {
        const existingOrders = await tx.order.findMany({
          where: { paymentId: fresh.paymentId },
          include: { items: true, vendor: { select: { shopName: true } } },
        });
        return { orders: existingOrders, payment: null, newlyCreated: false };
      }

      const payment = await tx.payment.create({
        data: {
          reference: paymentRef,
          customerId: fresh.customerId,
          amount: fresh.grandTotal,
          method: 'RAZORPAY',
          status: 'PAID',
          razorpayOrderId: rzpLink.order_id || rzpLink.id,
          razorpayPayId,
        },
      });

      const orders = await fulfillOrdersInTransaction(tx, {
        customerId: fresh.customerId,
        addressId: fresh.addressId,
        paymentId: payment.id,
        vendorGroups: snapshot.vendorGroups,
        couponRecord: snapshot.couponRecord,
      });

      await tx.pendingCheckout.update({
        where: { id: fresh.id },
        data: {
          status: 'PAID',
          paymentId: payment.id,
          razorpayPayId,
          razorpayOrderId: rzpLink.order_id ?? fresh.razorpayOrderId,
        },
      });

      return { orders, payment, newlyCreated: true };
    });

    if (txResult.newlyCreated) {
      await finalizeOrderPostCommit(txResult.orders);
      sendNotification({
        customerId: pending.customerId,
        type: 'PAYMENT_SUCCESS',
        title: `✅ Payment Confirmed (₹${Number(pending.grandTotal).toFixed(0)})`,
        body: `Your online payment via Razorpay succeeded and your order has been placed!`,
        data: { linkId: rzpLink.id, razorpayPayId },
      }).catch(() => {});
    }

    return {
      verified: true,
      alreadyProcessed: !txResult.newlyCreated,
      status: 'PAID',
      linkId: rzpLink.id,
      orders: txResult.orders,
    };
  })();

  inFlightCustomerVerifications.set(cleanKey, task);
  try {
    return await task;
  } finally {
    inFlightCustomerVerifications.delete(cleanKey);
  }
}

import { randomBytes } from 'crypto';
import { prisma } from '../../lib/prisma.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import {
  createRazorpayOrder,
  createRazorpayPaymentLink,
  getPublicRazorpayKeyId,
  getRazorpayPaymentLink,
  isRazorpayConfigured,
  verifyRazorpayPaymentSignature,
} from '../../lib/razorpay.js';
import { getPublicPaymentConfig } from '../admin/settings/settings.service.js';
import {
  computeWalletSplit,
  debitWalletForOrderInTx,
  finalizeOrderPostCommit,
  fulfillOrdersInTransaction,
  validateAndPrepareCartCheckout,
  type PreparedVendorGroup,
} from '../customer/customer.service.js';
import { sendNotification } from '../notification/notification.service.js';
import { createAuditLog } from '../audit/audit.service.js';

const inFlightCustomerVerifications = new Map<string, Promise<any>>();

interface PendingSnapshot {
  vendorGroups: PreparedVendorGroup[];
  couponRecord: { id: string; code: string } | null;
}

export async function createCustomerRazorpayLink(
  customerId: string,
  payload: { addressId: string; couponCode?: string; useWallet?: boolean },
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

  const split = await computeWalletSplit(customerId, prepared.summary.grandTotal, payload.useWallet);
  if (split.payableAmount <= 0) {
    throw new ValidationError('Your wallet balance covers the full order amount. Complete checkout using Wallet!');
  }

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
      walletAmount: split.walletAmount,
      payableAmount: split.payableAmount,
      itemsJson: snapshot as any,
      status: 'PENDING',
    },
  });

  const itemCount = prepared.vendorGroups.reduce((sum, g) => sum + g.items.length, 0);
  const rzpLink = await createRazorpayPaymentLink({
    referenceId: pending.id,
    amount: split.payableAmount,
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
    amount: split.payableAmount,
    walletUsed: split.walletAmount,
    grandTotal: prepared.summary.grandTotal,
    status: rzpLink.status,
    expiresAt: rzpLink.expire_by ? new Date(rzpLink.expire_by * 1000).toISOString() : null,
  };
}

async function finalizePendingCheckoutPayment(params: {
  pendingId: string;
  razorpayOrderId: string;
  razorpayPayId: string;
  razorpayLinkId?: string;
}) {
  const { pendingId, razorpayOrderId, razorpayPayId, razorpayLinkId } = params;
  const paymentRef = `rzp_${randomBytes(6).toString('hex')}`;

  const result = await prisma.$transaction(async (tx) => {
    const fresh = await tx.pendingCheckout.findUnique({ where: { id: pendingId } });
    if (!fresh) throw new NotFoundError('Checkout session missing');
    if (fresh.status === 'PAID' && fresh.paymentId) {
      const existingOrders = await tx.order.findMany({
        where: { paymentId: fresh.paymentId },
        include: { items: true, vendor: { select: { shopName: true } } },
      });
      return { fresh, orders: existingOrders, payment: null, newlyCreated: false };
    }

    const snapshot = fresh.itemsJson as unknown as PendingSnapshot;
    const walletAmt = Number(fresh.walletAmount || 0);
    const payment = await tx.payment.create({
      data: {
        reference: paymentRef,
        customerId: fresh.customerId,
        amount: walletAmt > 0 ? fresh.payableAmount : fresh.grandTotal,
        method: walletAmt > 0 ? 'RAZORPAY_WALLET' : 'RAZORPAY',
        status: 'PAID',
        razorpayOrderId,
        razorpayPayId,
      },
    });

    if (walletAmt > 0) {
      await debitWalletForOrderInTx(
        tx,
        fresh.customerId,
        walletAmt,
        paymentRef,
        `Partial order payment via Wallet (Razorpay Ref: ${razorpayPayId})`,
      );
    }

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
        razorpayOrderId,
      },
    });

    return { fresh, orders, payment, newlyCreated: true };
  });

  if (result.newlyCreated) {
    const pending = result.fresh;
    await finalizeOrderPostCommit(result.orders);
    const paidOnline =
      Number(pending.walletAmount || 0) > 0 ? Number(pending.payableAmount) : Number(pending.grandTotal);
    sendNotification({
      customerId: pending.customerId,
      type: 'PAYMENT_SUCCESS',
      title: `✅ Payment Confirmed (₹${Number(pending.grandTotal).toFixed(0)})`,
      body:
        Number(pending.walletAmount || 0) > 0
          ? `Paid ₹${paidOnline.toFixed(0)} via Razorpay + ₹${Number(pending.walletAmount).toFixed(0)} from Wallet. Your order has been placed!`
          : `Your online payment via Razorpay succeeded and your order has been placed!`,
      data: { razorpayOrderId, razorpayPayId },
    }).catch(() => {});

    createAuditLog({
      actorType: 'CUSTOMER',
      actorId: pending.customerId,
      action: 'ORDER_PAID_RAZORPAY',
      entityType: 'ORDER',
      entityId: result.orders[0]?.id ?? pending.id,
      details: {
        ...(razorpayLinkId ? { razorpayLinkId } : {}),
        razorpayOrderId,
        razorpayPayId,
        grandTotal: Number(pending.grandTotal),
        walletUsed: Number(pending.walletAmount || 0),
        paidOnline,
        orderNumbers: result.orders.map((o: any) => o.orderNumber),
      },
    }).catch(() => {});
  }

  return result;
}

export async function createCustomerRazorpayOrder(
  customerId: string,
  payload: { addressId: string; couponCode?: string; useWallet?: boolean },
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

  const split = await computeWalletSplit(customerId, prepared.summary.grandTotal, payload.useWallet);
  if (split.payableAmount <= 0) {
    throw new ValidationError('Your wallet balance covers the full order amount. Complete checkout using Wallet!');
  }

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
      walletAmount: split.walletAmount,
      payableAmount: split.payableAmount,
      itemsJson: snapshot as any,
      status: 'PENDING',
    },
  });

  const rzpOrder = await createRazorpayOrder({
    amount: split.payableAmount,
    receipt: pending.id,
    notes: {
      kind: 'CUSTOMER_ORDER',
      pendingCheckoutId: pending.id,
      customerId,
    },
  });

  await prisma.pendingCheckout.update({
    where: { id: pending.id },
    data: { razorpayOrderId: rzpOrder.id },
  });

  return {
    keyId: getPublicRazorpayKeyId(),
    pendingCheckoutId: pending.id,
    razorpayOrderId: rzpOrder.id,
    amountPaise: rzpOrder.amount,
    currency: rzpOrder.currency,
    amount: split.payableAmount,
    walletUsed: split.walletAmount,
    grandTotal: prepared.summary.grandTotal,
    prefill: {
      name: customer.name || 'All Time Market Customer',
      contact: customer.phone,
      email: customer.email || '',
    },
  };
}

export async function verifyCustomerRazorpayOrderSignature(
  expectedCustomerId: string,
  payload: {
    pendingCheckoutId?: string;
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  },
) {
  const { pendingCheckoutId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = payload;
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

  const pending = await prisma.pendingCheckout.findFirst({
    where: {
      OR: [
        ...(pendingCheckoutId ? [{ id: pendingCheckoutId }] : []),
        { razorpayOrderId: razorpay_order_id },
      ],
    },
  });
  if (!pending) throw new NotFoundError('Pending checkout session not found');
  if (pending.customerId !== expectedCustomerId) {
    throw new ForbiddenError('This payment session does not belong to your account');
  }

  const res = await finalizePendingCheckoutPayment({
    pendingId: pending.id,
    razorpayOrderId: razorpay_order_id,
    razorpayPayId: razorpay_payment_id,
  });

  return {
    verified: true,
    alreadyProcessed: !res.newlyCreated,
    status: 'PAID',
    orders: res.orders,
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
    const txResult = await finalizePendingCheckoutPayment({
      pendingId: pending.id,
      razorpayOrderId: rzpLink.order_id || rzpLink.id,
      razorpayPayId,
      razorpayLinkId: rzpLink.id,
    });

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

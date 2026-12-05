import { prisma } from '../../lib/prisma.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { createAuditLog } from '../audit/audit.service.js';
import { notifySettlementGenerated, sendNotification } from '../notification/notification.service.js';
import { getSettlementConfig } from '../admin/settings/settings.service.js';

export async function generateVendorSettlement(vendorId: string, startDate?: Date, endDate?: Date) {
  const periodEnd = endDate || new Date();
  const periodStart = startDate || new Date(periodEnd.getTime() - 7 * 24 * 60 * 60 * 1000); // last 7 days

  const [deliveredOrders, settlementCfg] = await Promise.all([
    prisma.order.findMany({
      where: {
        vendorId,
        status: 'DELIVERED',
        settlementId: null,
        deliveredAt: {
          gte: periodStart,
          lte: periodEnd,
        },
      },
    }),
    getSettlementConfig(),
  ]);

  if (deliveredOrders.length === 0) {
    throw new ValidationError('No eligible delivered orders found for settlement in this time period.');
  }

  const totalOrders = deliveredOrders.length;
  const grossAmount = deliveredOrders.reduce((sum, o) => sum + Number(o.grandTotal), 0);

  const commissionRate = settlementCfg.commissionPct / 100;
  const commissionAmount = Number((grossAmount * commissionRate).toFixed(2));
  const gstRate = settlementCfg.gstPct / 100;
  const gstAmount = Number((commissionAmount * gstRate).toFixed(2));
  const platformFee = 0; // standard platform fee
  const netAmount = Math.max(0, Number((grossAmount - (commissionAmount + gstAmount + platformFee)).toFixed(2)));

  const settlementNo = `SETL-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

  const settlement = await prisma.vendorSettlement.create({
    data: {
      vendorId,
      settlementNo,
      periodStart,
      periodEnd,
      totalOrders,
      grossAmount,
      commissionAmount,
      gstAmount,
      platformFee,
      netAmount,
      status: 'PENDING',
    },
  });

  await prisma.order.updateMany({
    where: { id: { in: deliveredOrders.map(o => o.id) } },
    data: { settlementId: settlement.id },
  });

  await createAuditLog({
    actorType: 'SYSTEM',
    action: 'SETTLEMENT_GENERATED',
    entityType: 'SETTLEMENT',
    entityId: settlement.id,
    details: { settlementNo, grossAmount, netAmount, totalOrders, vendorId },
  });

  await notifySettlementGenerated(settlement);

  return settlement;
}

export async function listSettlements(vendorId?: string, status?: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const where: any = {};
  if (vendorId) where.vendorId = vendorId;
  if (status) where.status = status;

  const [items, total] = await Promise.all([
    prisma.vendorSettlement.findMany({
      where,
      skip,
      take: limit,
      include: {
        vendor: { select: { id: true, shopName: true, phone: true, code: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.vendorSettlement.count({ where }),
  ]);

  return { items, total, page, limit };
}

export async function approveSettlement(settlementId: string, adminId: string, bankReference?: string) {
  const existing = await prisma.vendorSettlement.findUnique({ where: { id: settlementId } });
  if (!existing) throw new NotFoundError('Settlement not found');
  if (existing.status !== 'PENDING') throw new ValidationError('Settlement is not in PENDING state.');

  const resolvedRef = bankReference?.trim() || `BANK-TXN-${Date.now()}`;
  const now = new Date();

  const updatedSettlement = await prisma.$transaction(async (tx) => {
    const claimed = await tx.vendorSettlement.updateMany({
      where: { id: settlementId, status: 'PENDING' },
      data: {
        status: 'APPROVED',
        bankReference: resolvedRef,
        approvedBy: adminId,
        approvedAt: now,
        paidAt: now,
      },
    });
    if (claimed.count === 0) {
      throw new ValidationError('Settlement has already been processed.');
    }

    const updated = await tx.vendorSettlement.findUnique({ where: { id: settlementId } });

    const wallet = await tx.vendorWallet.upsert({
      where: { vendorId: existing.vendorId },
      create: {
        vendorId: existing.vendorId,
        balance: existing.netAmount,
        totalEarned: existing.netAmount,
      },
      update: {
        balance: { increment: existing.netAmount },
        totalEarned: { increment: existing.netAmount },
      },
    });

    await tx.vendorWalletTransaction.create({
      data: {
        vendorId: existing.vendorId,
        settlementId: existing.id,
        type: 'CREDIT',
        amount: existing.netAmount,
        balanceAfter: wallet.balance,
        description: `Settlement #${existing.settlementNo} payout credited to wallet.`,
        reference: resolvedRef,
      },
    });

    return updated!;
  });

  await createAuditLog({
    actorType: 'SUPER_ADMIN',
    actorId: adminId,
    action: 'SETTLEMENT_APPROVED',
    entityType: 'SETTLEMENT',
    entityId: existing.id,
    details: { netAmount: Number(existing.netAmount), bankReference: resolvedRef },
  });

  await sendNotification({
    vendorId: existing.vendorId,
    type: 'SETTLEMENT_PAID',
    title: '💸 Payout Credited!',
    body: `Settlement #${existing.settlementNo} of ₹${existing.netAmount} has been approved and credited to your account.`,
  });

  return updatedSettlement;
}

export async function rejectSettlement(settlementId: string, adminId: string, reason: string) {
  const existing = await prisma.vendorSettlement.findUnique({ where: { id: settlementId } });
  if (!existing) throw new NotFoundError('Settlement not found');
  if (existing.status !== 'PENDING') throw new ValidationError('Only pending settlements can be rejected.');

  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.vendorSettlement.updateMany({
      where: { id: settlementId, status: 'PENDING' },
      data: {
        status: 'REJECTED',
        rejectionReason: reason,
        approvedBy: adminId,
        approvedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      throw new ValidationError('Settlement has already been processed.');
    }

    // Release delivered orders so the vendor can re-claim them in a future settlement
    await tx.order.updateMany({
      where: { settlementId },
      data: { settlementId: null },
    });

    return tx.vendorSettlement.findUnique({ where: { id: settlementId } });
  });

  await createAuditLog({
    actorType: 'SUPER_ADMIN',
    actorId: adminId,
    action: 'SETTLEMENT_REJECTED',
    entityType: 'SETTLEMENT',
    entityId: existing.id,
    details: { reason },
  });

  return updated;
}

export async function getSettlementAudit(settlementId: string) {
  const settlement = await prisma.vendorSettlement.findUnique({
    where: { id: settlementId },
    include: {
      vendor: {
        select: { id: true, shopName: true, phone: true, code: true, email: true },
      },
      orders: {
        orderBy: { deliveredAt: 'desc' },
        select: {
          id: true,
          orderNumber: true,
          status: true,
          subtotal: true,
          discount: true,
          deliveryCharge: true,
          tax: true,
          grandTotal: true,
          deliveredAt: true,
          createdAt: true,
          customer: { select: { id: true, name: true, phone: true } },
          payment: { select: { status: true, method: true, reference: true, razorpayPayId: true } },
          items: { select: { id: true, name: true, quantity: true, unitPrice: true, total: true } },
        },
      },
      transactions: {
        orderBy: { createdAt: 'desc' },
      },
    },
  });
  if (!settlement) throw new NotFoundError('Settlement not found');

  const gross = Number(settlement.grossAmount);
  const comm = Number(settlement.commissionAmount);
  const gst = Number(settlement.gstAmount);
  const effectiveCommissionRate = gross > 0 ? comm / gross : 0;
  const effectiveGstRate = comm > 0 ? gst / comm : 0;

  return {
    settlement: {
      id: settlement.id,
      settlementNo: settlement.settlementNo,
      vendorId: settlement.vendorId,
      vendor: settlement.vendor,
      periodStart: settlement.periodStart,
      periodEnd: settlement.periodEnd,
      totalOrders: settlement.totalOrders,
      grossAmount: gross,
      commissionAmount: comm,
      commissionPct: Number((effectiveCommissionRate * 100).toFixed(2)),
      gstAmount: gst,
      gstPct: Number((effectiveGstRate * 100).toFixed(2)),
      platformFee: Number(settlement.platformFee),
      netAmount: Number(settlement.netAmount),
      status: settlement.status,
      bankReference: settlement.bankReference,
      rejectionReason: settlement.rejectionReason,
      paidAt: settlement.paidAt,
      createdAt: settlement.createdAt,
    },
    orders: settlement.orders.map((o) => {
      const orderGross = Number(o.grandTotal);
      const orderCommission = Number((orderGross * effectiveCommissionRate).toFixed(2));
      const orderGst = Number((orderCommission * effectiveGstRate).toFixed(2));
      const orderNet = Math.max(0, Number((orderGross - orderCommission - orderGst).toFixed(2)));
      return {
        ...o,
        subtotal: Number(o.subtotal),
        discount: Number(o.discount),
        deliveryCharge: Number(o.deliveryCharge),
        tax: Number(o.tax),
        grandTotal: orderGross,
        commissionCut: orderCommission,
        gstCut: orderGst,
        netEarned: orderNet,
        items: o.items.map((i) => ({ ...i, unitPrice: Number(i.unitPrice), total: Number(i.total) })),
      };
    }),
    transactions: settlement.transactions.map((t) => ({
      ...t,
      amount: Number(t.amount),
      balanceAfter: Number(t.balanceAfter),
    })),
  };
}

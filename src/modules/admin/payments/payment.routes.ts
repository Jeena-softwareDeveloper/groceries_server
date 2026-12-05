import { Router, type Request, type Response, type NextFunction } from 'express';
import { prisma } from '../../../lib/prisma.js';
import { sendSuccess } from '../../../utils/response.js';

const isPg = process.env.DATABASE_URL?.startsWith('postgres');
const modeObj: any = isPg ? { mode: 'insensitive' } : {};

export const paymentAdminRoutes = Router();

paymentAdminRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const tab = String(req.query.tab || 'orders');
    const status = req.query.status ? String(req.query.status) : 'ALL';
    const method = req.query.method ? String(req.query.method) : 'ALL';
    const search = req.query.search ? String(req.query.search).trim() : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const skip = (page - 1) * limit;

    const [
      onlinePaidAgg,
      codPaidAgg,
      codPendingAgg,
      walletDebitAgg,
      blueTickApprovedAgg,
      paidPaymentsCount,
      pendingCodCount,
      blueTickApprovedCount,
      pendingCheckoutsCount,
    ] = await Promise.all([
      prisma.payment.aggregate({
        where: { status: 'PAID', method: { in: ['RAZORPAY', 'RAZORPAY_WALLET'] } },
        _sum: { amount: true },
      }),
      prisma.payment.aggregate({
        where: { status: 'PAID', method: { in: ['COD', 'COD_WALLET'] } },
        _sum: { amount: true },
      }),
      prisma.payment.aggregate({
        where: { status: 'PENDING', method: { in: ['COD', 'COD_WALLET'] } },
        _sum: { amount: true },
      }),
      prisma.walletTransaction.aggregate({
        where: { type: 'ORDER_DEBIT' },
        _sum: { amount: true },
      }),
      prisma.vendorVerificationRequest.aggregate({
        where: { status: 'APPROVED' },
        _sum: { amount: true },
      }),
      prisma.payment.count({ where: { status: 'PAID' } }),
      prisma.payment.count({ where: { status: 'PENDING', method: { in: ['COD', 'COD_WALLET'] } } }),
      prisma.vendorVerificationRequest.count({ where: { status: 'APPROVED' } }),
      prisma.pendingCheckout.count({ where: { status: 'PENDING' } }),
    ]);

    const onlineGatewayCollected = Number(onlinePaidAgg._sum.amount ?? 0);
    const codCollected = Number(codPaidAgg._sum.amount ?? 0);
    const codPending = Number(codPendingAgg._sum.amount ?? 0);
    const walletOrdersRedeemed = Math.abs(Number(walletDebitAgg._sum.amount ?? 0));
    const blueTickCollected = Number(blueTickApprovedAgg._sum.amount ?? 0);
    const totalCollectedAll = onlineGatewayCollected + codCollected + blueTickCollected;

    const summary = {
      totalCollectedAll,
      onlineGatewayCollected,
      codCollected,
      codPending,
      walletOrdersRedeemed,
      blueTickCollected,
      paidPaymentsCount,
      pendingCodCount,
      blueTickApprovedCount,
      pendingCheckoutsCount,
    };

    if (tab === 'subscriptions') {
      const where: any = {};
      if (status && status !== 'ALL') where.status = status;
      if (search) {
        where.OR = [
          { utrNumber: { contains: search, ...modeObj } },
          { planName: { contains: search, ...modeObj } },
          { vendor: { shopName: { contains: search, ...modeObj } } },
          { vendor: { phone: { contains: search } } },
        ];
      }

      const [rows, total] = await Promise.all([
        prisma.vendorVerificationRequest.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            vendor: { select: { id: true, shopName: true, phone: true, code: true } },
          },
        }),
        prisma.vendorVerificationRequest.count({ where }),
      ]);

      return sendSuccess(
        res,
        {
          summary,
          items: rows.map((r) => ({
            ...r,
            amount: Number(r.amount),
          })),
        },
        200,
        { page, limit, total },
      );
    }

    if (tab === 'pending_checkouts') {
      const where: any = {};
      if (status && status !== 'ALL') where.status = status;
      if (search) {
        where.OR = [
          { id: { contains: search, ...modeObj } },
          { razorpayOrderId: { contains: search, ...modeObj } },
          { razorpayLinkId: { contains: search, ...modeObj } },
          { customer: { name: { contains: search, ...modeObj } } },
          { customer: { phone: { contains: search } } },
        ];
      }

      const [rows, total] = await Promise.all([
        prisma.pendingCheckout.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            customer: { select: { id: true, name: true, phone: true } },
          },
        }),
        prisma.pendingCheckout.count({ where }),
      ]);

      return sendSuccess(
        res,
        {
          summary,
          items: rows.map((p) => ({
            id: p.id,
            customer: p.customer,
            subtotal: Number(p.subtotal),
            discount: Number(p.discount),
            deliveryCharge: Number(p.deliveryCharge),
            grandTotal: Number(p.grandTotal),
            walletAmount: Number(p.walletAmount),
            payableAmount: Number(p.payableAmount),
            razorpayOrderId: p.razorpayOrderId,
            razorpayLinkId: p.razorpayLinkId,
            razorpayPayId: p.razorpayPayId,
            status: p.status,
            paymentId: p.paymentId,
            createdAt: p.createdAt,
          })),
        },
        200,
        { page, limit, total },
      );
    }

    // Default tab: 'orders' (Payment table with linked Orders & Vendors)
    const where: any = {};
    if (status && status !== 'ALL') where.status = status;
    if (method && method !== 'ALL') where.method = method;
    if (search) {
      where.OR = [
        { reference: { contains: search, ...modeObj } },
        { razorpayOrderId: { contains: search, ...modeObj } },
        { razorpayPayId: { contains: search, ...modeObj } },
        { customer: { name: { contains: search, ...modeObj } } },
        { customer: { phone: { contains: search } } },
        { orders: { some: { orderNumber: { contains: search, ...modeObj } } } },
        { orders: { some: { vendor: { shopName: { contains: search, ...modeObj } } } } },
      ];
    }

    const [rows, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          orders: {
            select: {
              id: true,
              orderNumber: true,
              status: true,
              subtotal: true,
              discount: true,
              deliveryCharge: true,
              grandTotal: true,
              vendor: { select: { id: true, shopName: true, code: true, phone: true } },
            },
          },
        },
      }),
      prisma.payment.count({ where }),
    ]);

    return sendSuccess(
      res,
      {
        summary,
        items: rows.map((p) => ({
          id: p.id,
          reference: p.reference,
          amount: Number(p.amount),
          ordersGrandTotal: p.orders.reduce((sum, o) => sum + Number(o.grandTotal), 0),
          status: p.status,
          method: p.method,
          razorpayOrderId: p.razorpayOrderId,
          razorpayPayId: p.razorpayPayId,
          createdAt: p.createdAt,
          customer: p.customer,
          orders: p.orders.map((o) => ({
            ...o,
            subtotal: Number(o.subtotal),
            discount: Number(o.discount),
            deliveryCharge: Number(o.deliveryCharge),
            grandTotal: Number(o.grandTotal),
          })),
        })),
      },
      200,
      { page, limit, total },
    );
  } catch (e) {
    next(e);
  }
});

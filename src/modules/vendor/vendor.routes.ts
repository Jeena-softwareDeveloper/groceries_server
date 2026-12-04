import { prisma } from '../../lib/prisma.js';
import { Router } from 'express';
import { authenticate, authorize } from '../auth/auth.service.js';
import { sendSuccess } from '../../utils/response.js';
import { paramId } from '../../utils/params.js';
import * as svc from './vendor.service.js';
import { vendorProfileSchema, productSchema, offerSchema } from './vendor.schemas.js';

export const vendorRoutes = Router();
vendorRoutes.use(authenticate, authorize('VENDOR'));

// ─── Categories (for product form dropdowns) ──────────────────────────────────
vendorRoutes.get('/categories', async (_req, res, next) => {
  try {
    const { prisma } = await import('../../lib/prisma.js');
    sendSuccess(res, await prisma.category.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
      select: { id: true, name: true, slug: true, children: { select: { id: true, name: true, slug: true } } },
    }));
  } catch (e) { next(e); }
});

// ─── Dashboard ────────────────────────────────────────────────────────────────
vendorRoutes.get('/dashboard', async (req, res, next) => {
  try { sendSuccess(res, await svc.getVendorDashboard(req.user!.sub)); } catch (e) { next(e); }
});

// ─── Profile ──────────────────────────────────────────────────────────────────
vendorRoutes.get('/profile', async (req, res, next) => {
  try { sendSuccess(res, await svc.getVendorProfile(req.user!.sub)); } catch (e) { next(e); }
});
vendorRoutes.put('/profile', async (req, res, next) => {
  try {
    const data = vendorProfileSchema.parse(req.body);
    sendSuccess(res, await svc.updateVendorProfile(req.user!.sub, data)); 
  } catch (e) { next(e); }
});

// ─── Products ─────────────────────────────────────────────────────────────────
vendorRoutes.get('/products', async (req, res, next) => {
  try {
    const r = await svc.listVendorProducts(
      req.user!.sub,
      Number(req.query.page) || 1,
      Number(req.query.limit) || 20,
      req.query.status as string | undefined,
      req.query.search as string | undefined,
    );
    sendSuccess(res, r.items, 200, { page: r.page, limit: r.limit, total: r.total });
  } catch (e) { next(e); }
});
vendorRoutes.post('/products', async (req, res, next) => {
  try { 
    const data = productSchema.parse(req.body);
    sendSuccess(res, await svc.createProduct(req.user!.sub, data), 201); 
  } catch (e) { next(e); }
});
vendorRoutes.put('/products/:id', async (req, res, next) => {
  try { 
    const data = productSchema.partial().parse(req.body);
    sendSuccess(res, await svc.updateProduct(req.user!.sub, paramId(req), data)); 
  } catch (e) { next(e); }
});
vendorRoutes.post('/products/:id/submit-approval', async (req, res, next) => {
  try { sendSuccess(res, await svc.submitProductForApproval(req.user!.sub, paramId(req))); } catch (e) { next(e); }
});
vendorRoutes.post('/products/:id/publish', async (req, res, next) => {
  try { sendSuccess(res, await svc.publishProduct(req.user!.sub, paramId(req), 'PUBLISHED')); } catch (e) { next(e); }
});
vendorRoutes.post('/products/:id/unpublish', async (req, res, next) => {
  try { sendSuccess(res, await svc.publishProduct(req.user!.sub, paramId(req), 'DRAFT')); } catch (e) { next(e); }
});
vendorRoutes.delete('/products/:id', async (req, res, next) => {
  try { await svc.deleteProduct(req.user!.sub, paramId(req)); sendSuccess(res, { deleted: true }); } catch (e) { next(e); }
});

// ─── Inventory ────────────────────────────────────────────────────────────────
vendorRoutes.get('/inventory', async (req, res, next) => {
  try {
    const r = await svc.listInventory(req.user!.sub, Number(req.query.page) || 1, Number(req.query.limit) || 50);
    sendSuccess(res, r.items, 200, { page: r.page, limit: r.limit, total: r.total });
  } catch (e) { next(e); }
});
vendorRoutes.put('/inventory/:productId', async (req, res, next) => {
  try { sendSuccess(res, await svc.updateInventory(req.user!.sub, paramId(req, 'productId'), Number(req.body.stock))); } catch (e) { next(e); }
});

// ─── Orders ───────────────────────────────────────────────────────────────────
vendorRoutes.get('/orders', async (req, res, next) => {
  try {
    const r = await svc.listVendorOrders(
      req.user!.sub,
      req.query.status as string | undefined,
      Number(req.query.page) || 1,
      Number(req.query.limit) || 20,
      req.query.search as string | undefined,
    );
    sendSuccess(res, r.items, 200, { page: r.page, limit: r.limit, total: r.total });
  } catch (e) { next(e); }
});
vendorRoutes.patch('/orders/:id', async (req, res, next) => {
  try { sendSuccess(res, await svc.updateOrderStatus(req.user!.sub, paramId(req), req.body.status)); } catch (e) { next(e); }
});

// ─── Customers ────────────────────────────────────────────────────────────────
vendorRoutes.get('/customers', async (req, res, next) => {
  try {
    const r = await svc.listVendorCustomers(
      req.user!.sub,
      Number(req.query.page) || 1,
      Number(req.query.limit) || 20,
      req.query.search as string | undefined,
    );
    sendSuccess(res, r.items, 200, { page: r.page, limit: r.limit, total: r.total });
  } catch (e) { next(e); }
});

// ─── Finance ─────────────────────────────────────────────────────────────────
vendorRoutes.get('/finance', async (req, res, next) => {
  try { sendSuccess(res, await svc.getVendorFinance(req.user!.sub)); } catch (e) { next(e); }
});
vendorRoutes.post('/finance/claim', async (req, res, next) => {
  try { sendSuccess(res, await svc.claimVendorPayout(req.user!.sub), 201); } catch (e) { next(e); }
});

// ─── Notifications ────────────────────────────────────────────────────────────
vendorRoutes.get('/notifications', async (req, res, next) => {
  try {
    const r = await svc.listVendorNotifications(req.user!.sub, Number(req.query.page) || 1, Number(req.query.limit) || 20);
    sendSuccess(res, r.items, 200, { page: r.page, limit: r.limit, total: r.total });
  } catch (e) { next(e); }
});
vendorRoutes.patch('/notifications/:id/read', async (req, res, next) => {
  try { sendSuccess(res, await svc.markNotificationRead(req.user!.sub, paramId(req))); } catch (e) { next(e); }
});
vendorRoutes.post('/notifications/read-all', async (req, res, next) => {
  try { sendSuccess(res, await svc.markAllNotificationsRead(req.user!.sub)); } catch (e) { next(e); }
});

vendorRoutes.post('/push-token', async (req, res, next) => {
  try {
    const { token, fcmToken } = req.body;
    if (!token && !fcmToken) {
      res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'token or fcmToken is required' }, data: null });
      return;
    }
    const tokenUpdate: Record<string, string> = {};
    if (token) tokenUpdate.pushToken = token;
    if (fcmToken) tokenUpdate.fcmToken = fcmToken;

    await prisma.vendor.update({
      where: { id: req.user!.sub },
      data: tokenUpdate,
    }).catch(() => {});
    sendSuccess(res, { registered: true });
  } catch (e) { next(e); }
});
vendorRoutes.post('/notifications/test', async (req, res, next) => {
  try {
    const { sendNotification } = await import('../notification/notification.service.js');
    const notif = await sendNotification({
      vendorId: req.user!.sub,
      type: 'TEST_PUSH',
      title: '🔔 Vendor Test Notification',
      body: 'Vendor push notifications are working!',
    });
    sendSuccess(res, notif);
  } catch (e) { next(e); }
});

// ─── Bulk Enquiries / Buyer Leads ─────────────────────────────────────────────
vendorRoutes.get('/enquiries', async (req, res, next) => {
  try {
    const r = await svc.listVendorEnquiries(
      req.user!.sub,
      req.query.status as string | undefined,
      Number(req.query.page) || 1,
      Number(req.query.limit) || 30,
    );
    sendSuccess(res, r);
  } catch (e) { next(e); }
});

vendorRoutes.patch('/enquiries/:id', async (req, res, next) => {
  try {
    const { status, quotedPrice, vendorReply } = req.body as {
      status?: string;
      quotedPrice?: number | null;
      vendorReply?: string | null;
    };
    sendSuccess(
      res,
      await svc.updateVendorEnquiry(req.user!.sub, paramId(req), {
        status,
        quotedPrice: quotedPrice !== undefined && quotedPrice !== null && quotedPrice !== ('' as any) ? Number(quotedPrice) : quotedPrice,
        vendorReply,
      }),
    );
  } catch (e) { next(e); }
});

// ─── Offers ───────────────────────────────────────────────────────────────────
vendorRoutes.get('/offers', async (req, res, next) => {
  try { sendSuccess(res, await svc.listVendorOffers(req.user!.sub)); } catch (e) { next(e); }
});
vendorRoutes.post('/offers', async (req, res, next) => {
  try { 
    const data = offerSchema.parse(req.body);
    sendSuccess(res, await svc.createVendorOffer(req.user!.sub, data), 201); 
  } catch (e) { next(e); }
});
vendorRoutes.put('/offers/:id', async (req, res, next) => {
  try { 
    const data = offerSchema.partial().parse(req.body);
    sendSuccess(res, await svc.updateVendorOffer(req.user!.sub, paramId(req), data)); 
  } catch (e) { next(e); }
});
vendorRoutes.delete('/offers/:id', async (req, res, next) => {
  try { await svc.deleteVendorOffer(req.user!.sub, paramId(req)); sendSuccess(res, { deleted: true }); } catch (e) { next(e); }
});


// ─── Premium Verification ─────────────────────────────────────────────────────
vendorRoutes.get('/premium/config', async (_req, res, next) => {
  try {
    const { getPremiumConfig } = await import('../verification/verification.service.js');
    sendSuccess(res, await getPremiumConfig());
  } catch (e) { next(e); }
});

vendorRoutes.get('/premium/status', async (req, res, next) => {
  try {
    const { getVendorPremiumStatus } = await import('../verification/verification.service.js');
    sendSuccess(res, await getVendorPremiumStatus(req.user!.sub));
  } catch (e) { next(e); }
});

vendorRoutes.post('/premium/subscribe', async (req, res, next) => {
  try {
    const { submitVerificationPayment } = await import('../verification/verification.service.js');
    sendSuccess(res, await submitVerificationPayment(req.user!.sub, req.body), 201);
  } catch (e) { next(e); }
});

vendorRoutes.post('/premium/cashfree-link', async (req, res, next) => {
  try {
    const { createCashfreePremiumLink } = await import('../verification/verification.service.js');
    sendSuccess(res, await createCashfreePremiumLink(req.user!.sub, req.body?.planId), 201);
  } catch (e) { next(e); }
});

vendorRoutes.post('/premium/cashfree-verify', async (req, res, next) => {
  try {
    const { verifyCashfreePremiumLink } = await import('../verification/verification.service.js');
    sendSuccess(res, await verifyCashfreePremiumLink(req.user!.sub, req.body?.linkId));
  } catch (e) { next(e); }
});

vendorRoutes.post('/premium/razorpay-link', async (req, res, next) => {
  try {
    const { createRazorpayPremiumLink } = await import('../verification/verification.service.js');
    sendSuccess(res, await createRazorpayPremiumLink(req.user!.sub, req.body?.planId), 201);
  } catch (e) { next(e); }
});

vendorRoutes.post('/premium/razorpay-verify', async (req, res, next) => {
  try {
    const { verifyRazorpayPremiumLink } = await import('../verification/verification.service.js');
    sendSuccess(res, await verifyRazorpayPremiumLink(req.user!.sub, req.body?.linkId));
  } catch (e) { next(e); }
});

vendorRoutes.post('/premium/razorpay-order', async (req, res, next) => {
  try {
    const { createRazorpayPremiumOrder } = await import('../verification/verification.service.js');
    sendSuccess(res, await createRazorpayPremiumOrder(req.user!.sub, req.body?.planId), 201);
  } catch (e) { next(e); }
});

vendorRoutes.post('/premium/razorpay-verify-order', async (req, res, next) => {
  try {
    const { verifyRazorpayPremiumOrderSignature } = await import('../verification/verification.service.js');
    sendSuccess(
      res,
      await verifyRazorpayPremiumOrderSignature(req.user!.sub, {
        razorpay_order_id: String(req.body?.razorpay_order_id ?? ''),
        razorpay_payment_id: String(req.body?.razorpay_payment_id ?? ''),
        razorpay_signature: String(req.body?.razorpay_signature ?? ''),
      }),
    );
  } catch (e) { next(e); }
});

// ─── Customer Invite & Welcome Offer ──────────────────────────────────────────
vendorRoutes.get('/invite', async (req, res, next) => {
  try {
    const { getVendorInviteDashboard } = await import('../referral/referral.service.js');
    sendSuccess(res, await getVendorInviteDashboard(req.user!.sub));
  } catch (e) { next(e); }
});

vendorRoutes.put('/invite', async (req, res, next) => {
  try {
    const { updateVendorInviteOffer } = await import('../referral/referral.service.js');
    sendSuccess(res, await updateVendorInviteOffer(req.user!.sub, req.body));
  } catch (e) { next(e); }
});

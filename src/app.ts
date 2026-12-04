import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { requestLogger } from './middleware/requestLogger.js';
import { globalRateLimiter } from './middleware/rateLimiter.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { uploadRoutes } from './modules/upload/upload.routes.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { vendorRoutes } from './modules/vendor/vendor.routes.js';
import { customerRoutes } from './modules/customer/customer.routes.js';
import { configRoutes } from './modules/config/config.routes.js';
import { sendError, sendSuccess } from './utils/response.js';
import { verifyCashfreeWebhookSignature } from './lib/cashfree.js';
import { verifyRazorpayWebhookSignature } from './lib/razorpay.js';
import { swaggerSpec } from './docs/swagger.js';
import path from 'path';
import { getFileFromFTP } from './modules/upload/upload.controller.js';

export function createApp() {
  const app = express();
  
  // Serve uploaded files via FTP proxy
  app.get('/uploads/*', getFileFromFTP);

  app.set('trust proxy', 1); // Trust first proxy (Cloudflare/Nginx/AWS) to get correct real client IPs
  const allowedOrigins = env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);

  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$/.test(origin)) {
          return callback(null, true);
        }
        if (/\.vercel\.app\/?$/.test(origin) || /^https:\/\/groceries-admin-xi\.vercel\.app\/?$/.test(origin)) {
          return callback(null, true);
        }
        if (/^https?:\/\/(?:[a-zA-Z0-9-]+\.)*alltimemarket\.in\/?$/.test(origin)) {
          return callback(null, true);
        }
        callback(new Error('Not allowed by CORS'));
      },
      credentials: true,
    }),
  );
  app.use(cookieParser());
  app.use(
    express.json({
      limit: '10mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    }),
  );
  app.use(requestLogger);
  app.use(globalRateLimiter);

  // Normalize duplicate /api/v1 prefix if client accidentally sent /api/v1/api/v1/...
  app.use((req, _res, next) => {
    if (req.url.startsWith('/api/v1/api/v1/')) {
      req.url = req.url.replace(/^\/api\/v1\/api\/v1\//, '/api/v1/');
    }
    next();
  });

  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
  app.use('/api/v1/health', healthRoutes);
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/upload', uploadRoutes);
  app.use('/api/v1/admin', adminRoutes);
  app.use('/api/v1/vendor', vendorRoutes);
  app.use('/api/v1/customer', customerRoutes);
  app.use('/api/v1/config', configRoutes);

  // Cashfree Payment Link Webhook (public, HMAC-verified)
  app.post('/api/v1/webhooks/cashfree', async (req, res, next) => {
    try {
      const signature = req.headers['x-webhook-signature'] as string | undefined;
      const timestamp = req.headers['x-webhook-timestamp'] as string | undefined;
      const rawBody = (req as express.Request & { rawBody?: string }).rawBody;

      if (!verifyCashfreeWebhookSignature(signature, timestamp, rawBody)) {
        return sendError(res, 'INVALID_SIGNATURE', 'Invalid Cashfree webhook signature', 401);
      }

      const data = req.body?.data;
      if (
        data?.link_id &&
        data?.link_status === 'PAID' &&
        data?.link_notes?.type === 'VENDOR_BLUE_TICK'
      ) {
        const { verifyCashfreePremiumLink } = await import('./modules/verification/verification.service.js');
        await verifyCashfreePremiumLink(undefined, String(data.link_id));
      }

      return sendSuccess(res, { received: true });
    } catch (e) {
      return next(e);
    }
  });

  // Razorpay Payment Link Webhook (public, HMAC-SHA256 verified)
  app.post('/api/v1/webhooks/razorpay', async (req, res, next) => {
    try {
      const signature = req.headers['x-razorpay-signature'] as string | undefined;
      const rawBody = (req as express.Request & { rawBody?: string }).rawBody;

      if (!verifyRazorpayWebhookSignature(signature, rawBody)) {
        return sendError(res, 'INVALID_SIGNATURE', 'Invalid Razorpay webhook signature', 401);
      }

      const event = req.body?.event;
      const plink = req.body?.payload?.payment_link?.entity;
      if (event === 'payment_link.paid' && plink?.id) {
        const kind = plink?.notes?.kind;
        if (kind === 'VENDOR_BLUE_TICK') {
          const { verifyRazorpayPremiumLink } = await import('./modules/verification/verification.service.js');
          await verifyRazorpayPremiumLink(undefined, String(plink.id));
        } else if (kind === 'CUSTOMER_ORDER') {
          const { verifyCustomerRazorpayLink } = await import('./modules/payment/razorpay.service.js');
          await verifyCustomerRazorpayLink(undefined, String(plink.id));
        }
      }

      return sendSuccess(res, { received: true });
    } catch (e) {
      return next(e);
    }
  });

  // HTTPS redirect bridge after Razorpay Payment Link completion -> returns cleanly into mobile app
  app.get('/api/v1/webhooks/razorpay-callback', (req, res) => {
    const linkId = String(req.query.razorpay_payment_link_id ?? '');
    const status = String(req.query.razorpay_payment_link_status ?? '');
    const deepLink = `districtmart://payment-callback?linkId=${encodeURIComponent(linkId)}&status=${encodeURIComponent(status)}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html>
  <head>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Returning to All Time Market...</title>
    <style>
      body { font-family: system-ui, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #f0fdf4; color: #14532d; text-align: center; padding: 24px; }
      a { display: inline-block; margin-top: 16px; padding: 12px 24px; background: #16a34a; color: #fff; border-radius: 10px; text-decoration: none; font-weight: 700; }
    </style>
  </head>
  <body>
    <h2>Payment Processed</h2>
    <p>Taking you back to All Time Market...</p>
    <a href="${deepLink}">Return to App</a>
    <script>window.location.href = ${JSON.stringify(deepLink)};</script>
  </body>
</html>`);
  });

  app.use((_req, res) => {
    sendError(res, 'NOT_FOUND', 'Route not found', 404);
  });

  app.use(errorHandler);
  return app;
}

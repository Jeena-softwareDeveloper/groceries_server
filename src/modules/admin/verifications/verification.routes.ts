import { Router } from 'express';
import { sendSuccess } from '../../../utils/response.js';
import { paramId } from '../../../utils/params.js';
import * as svc from '../../verification/verification.service.js';
import type { Request, Response, NextFunction } from 'express';

export const verificationAdminRoutes = Router();

verificationAdminRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await svc.listVerificationRequests(
      req.query.status as string | undefined,
      Number(req.query.page) || 1,
      Number(req.query.limit) || 20,
      req.query.search as string | undefined
    );
    sendSuccess(res, { items: result.items, counts: result.counts }, 200, {
      page: result.page,
      limit: result.limit,
      total: result.total,
    });
  } catch (e) {
    next(e);
  }
});

verificationAdminRoutes.post('/:id/approve', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await svc.approveVerificationRequest(
      paramId(req),
      req.user!.sub,
      req.body.durationDays ? Number(req.body.durationDays) : undefined
    );
    sendSuccess(res, result);
  } catch (e) {
    next(e);
  }
});

verificationAdminRoutes.post('/:id/reject', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const reason = req.body.reason?.trim() || 'Payment could not be verified with given UTR / screenshot';
    const result = await svc.rejectVerificationRequest(paramId(req), req.user!.sub, reason);
    sendSuccess(res, result);
  } catch (e) {
    next(e);
  }
});

verificationAdminRoutes.put('/vendor/:vendorId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const vendorId = Array.isArray(req.params.vendorId) ? req.params.vendorId[0] : req.params.vendorId;
    const result = await svc.manageVendorSubscription(vendorId, {
      isVerified: Boolean(req.body.isVerified),
      expiresAt: req.body.expiresAt,
      adminId: req.user!.sub,
    });
    sendSuccess(res, result);
  } catch (e) {
    next(e);
  }
});

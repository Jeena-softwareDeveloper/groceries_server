import { Router, type Request, type Response, type NextFunction } from 'express';
import { sendSuccess } from '../../../utils/response.js';
import { paramId } from '../../../utils/params.js';
import * as svc from '../../settlement/settlement.service.js';
import { getSettlementConfig, updateSettings } from '../settings/settings.service.js';

export const settlementAdminRoutes = Router();

settlementAdminRoutes.get('/config', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    sendSuccess(res, await getSettlementConfig());
  } catch (e) {
    next(e);
  }
});

settlementAdminRoutes.put('/config', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawComm = Number(req.body?.commissionPct);
    const rawGst = Number(req.body?.gstPct);
    const commissionPct = Number.isFinite(rawComm) ? Math.min(100, Math.max(0, rawComm)) : 5;
    const gstPct = Number.isFinite(rawGst) ? Math.min(100, Math.max(0, rawGst)) : 18;
    await updateSettings({
      settlementCommissionPct: commissionPct,
      settlementGstPct: gstPct,
    });
    sendSuccess(res, { commissionPct, gstPct });
  } catch (e) {
    next(e);
  }
});

settlementAdminRoutes.get('/:id/audit', async (req: Request, res: Response, next: NextFunction) => {
  try {
    sendSuccess(res, await svc.getSettlementAudit(paramId(req)));
  } catch (e) {
    next(e);
  }
});

settlementAdminRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { vendorId, status, page, limit } = req.query;
    const r = await svc.listSettlements(
      vendorId as string | undefined,
      status as string | undefined,
      Number(page) || 1,
      Number(limit) || 20
    );
    sendSuccess(res, r.items, 200, { page: r.page, limit: r.limit, total: r.total });
  } catch (e) {
    next(e);
  }
});

settlementAdminRoutes.post('/generate', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { vendorId, startDate, endDate } = req.body;
    const settlement = await svc.generateVendorSettlement(
      vendorId,
      startDate ? new Date(startDate) : undefined,
      endDate ? new Date(endDate) : undefined
    );
    sendSuccess(res, settlement, 201);
  } catch (e) {
    next(e);
  }
});

settlementAdminRoutes.post('/:id/approve', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { bankReference } = req.body;
    const result = await svc.approveSettlement(paramId(req), req.user!.sub, bankReference);
    sendSuccess(res, result);
  } catch (e) {
    next(e);
  }
});

settlementAdminRoutes.post('/:id/reject', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = req.body;
    const result = await svc.rejectSettlement(paramId(req), req.user!.sub, reason || 'Rejected by Admin');
    sendSuccess(res, result);
  } catch (e) {
    next(e);
  }
});

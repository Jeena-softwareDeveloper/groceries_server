import { Router } from 'express';
import { sendSuccess } from '../../../utils/response.js';
import { paramId } from '../../../utils/params.js';
import {
  adminApproveWithdrawal,
  adminGetReferralOverview,
  adminRejectWithdrawal,
  runMonthlySalaryPayouts,
} from '../../referral/referral.service.js';

export const referralAdminRoutes = Router();

referralAdminRoutes.get('/overview', async (_req, res, next) => {
  try {
    sendSuccess(res, await adminGetReferralOverview());
  } catch (e) {
    next(e);
  }
});

referralAdminRoutes.post('/payouts/run', async (req, res, next) => {
  try {
    const includeCurrentMonth = Boolean(req.body?.includeCurrentMonth ?? true);
    sendSuccess(res, await runMonthlySalaryPayouts({ includeCurrentMonth }));
  } catch (e) {
    next(e);
  }
});

referralAdminRoutes.post('/withdrawals/:id/approve', async (req, res, next) => {
  try {
    sendSuccess(
      res,
      await adminApproveWithdrawal(paramId(req), req.user!.sub, {
        transactionRef: req.body?.transactionRef,
        adminRemarks: req.body?.adminRemarks,
      }),
    );
  } catch (e) {
    next(e);
  }
});

referralAdminRoutes.post('/withdrawals/:id/reject', async (req, res, next) => {
  try {
    sendSuccess(
      res,
      await adminRejectWithdrawal(
        paramId(req),
        req.user!.sub,
        req.body?.reason || 'Rejected by admin',
      ),
    );
  } catch (e) {
    next(e);
  }
});

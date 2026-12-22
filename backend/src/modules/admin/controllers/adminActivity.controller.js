import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { adminActivityService } from '../services/adminActivity.service.js';

export const adminActivityController = {
  summary: asyncHandler(async (_req, res) => {
    const data = await adminActivityService.summary();
    return sendSuccess(res, 'Admin activity summary.', data, HTTP_STATUS.OK);
  }),
  logins: asyncHandler(async (req, res) => {
    const data = await adminActivityService.listLogins(req.query);
    return sendSuccess(res, 'Admin sign-in activity.', data, HTTP_STATUS.OK);
  }),
  auditLogs: asyncHandler(async (req, res) => {
    const data = await adminActivityService.listAuditLogs(req.query);
    return sendSuccess(res, 'Admin actions.', data, HTTP_STATUS.OK);
  }),
};

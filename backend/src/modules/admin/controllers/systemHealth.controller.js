import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { systemHealthService } from '../services/systemHealth.service.js';

export const systemHealthController = {
  report: asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const data = await systemHealthService.report();
    return sendSuccess(res, 'System health checked.', data, HTTP_STATUS.OK);
  }),
};

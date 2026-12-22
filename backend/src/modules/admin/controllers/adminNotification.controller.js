import { adminNotificationService } from '../services/adminNotification.service.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

export const adminNotificationController = {
  send: async (req, res, next) => {
    try {
      const result = await adminNotificationService.send(req.body || {}, req.notificationMedia || {}, req.adminUser, req);
      const message = result.duplicate ? 'This notification was already sent.' : 'Notification sent.';
      return sendSuccess(res, message, result, result.duplicate ? HTTP_STATUS.OK : HTTP_STATUS.CREATED);
    } catch (err) {
      next(err);
    }
  },

  recipients: async (req, res, next) => {
    try {
      return sendSuccess(res, 'Shops', await adminNotificationService.searchRecipients(req.query));
    } catch (err) {
      next(err);
    }
  },

  history: async (req, res, next) => {
    try {
      return sendSuccess(res, 'Notification history', await adminNotificationService.history(req.query));
    } catch (err) {
      next(err);
    }
  },
};

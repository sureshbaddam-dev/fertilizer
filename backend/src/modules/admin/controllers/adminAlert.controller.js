import mongoose from 'mongoose';
import { adminAlertService } from '../services/adminAlert.service.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

export const adminAlertController = {
  list: async (req, res, next) => {
    try {
      const data = await adminAlertService.list({ unreadOnly: req.query.unreadOnly === 'true', limit: req.query.limit });
      return sendSuccess(res, 'Alerts fetched successfully', data);
    } catch (err) {
      next(err);
    }
  },

  markRead: async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.alertId)) throw new AppError('Alert not found.', HTTP_STATUS.NOT_FOUND);
      return sendSuccess(res, 'Alert marked as read', await adminAlertService.markRead(req.params.alertId));
    } catch (err) {
      next(err);
    }
  },
};

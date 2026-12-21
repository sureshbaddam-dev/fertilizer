import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { announcementService } from '../services/announcement.service.js';

export const announcementController = {
  list: asyncHandler(async (req, res) => sendSuccess(res, 'Announcements.', await announcementService.list(req.query), HTTP_STATUS.OK)),
  get: asyncHandler(async (req, res) => sendSuccess(res, 'Announcement.', { announcement: await announcementService.get(req.params.id) }, HTTP_STATUS.OK)),
  create: asyncHandler(async (req, res) => sendSuccess(res, 'Announcement saved.', { announcement: await announcementService.create(req.body, req.user, req) }, HTTP_STATUS.CREATED)),
  update: asyncHandler(async (req, res) => sendSuccess(res, 'Announcement updated.', { announcement: await announcementService.update(req.params.id, req.body, req.user, req) }, HTTP_STATUS.OK)),
  publish: asyncHandler(async (req, res) => sendSuccess(res, 'Announcement published.', { announcement: await announcementService.publish(req.params.id, req.user, req) }, HTTP_STATUS.OK)),
  unpublish: asyncHandler(async (req, res) => sendSuccess(res, 'Announcement unpublished.', { announcement: await announcementService.unpublish(req.params.id, req.user, req) }, HTTP_STATUS.OK)),
};

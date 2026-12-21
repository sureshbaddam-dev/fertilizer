import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { dataTransferService } from '../services/dataTransfer.service.js';

const ids = (body = {}) => ({ sourceUserId: body.sourceUserId, destinationUserId: body.destinationUserId });

export const dataTransferController = {
  preview: asyncHandler(async (req, res) => sendSuccess(res, 'Copy preview.', { preview: await dataTransferService.preview(ids(req.body)) }, HTTP_STATUS.OK)),
  execute: asyncHandler(async (req, res) => sendSuccess(res, 'Shop data copied.', {
    transfer: await dataTransferService.execute({ ...ids(req.body), confirmationText: req.body?.confirmationText }, req.user, req),
  }, HTTP_STATUS.CREATED)),
  history: asyncHandler(async (req, res) => sendSuccess(res, 'Copy history.', await dataTransferService.history(req.query), HTTP_STATUS.OK)),
  get: asyncHandler(async (req, res) => sendSuccess(res, 'Copy.', { transfer: await dataTransferService.get(req.params.id) }, HTTP_STATUS.OK)),
  undo: asyncHandler(async (req, res) => sendSuccess(res, 'Copy undone.', {
    transfer: await dataTransferService.undo(req.params.id, { confirmationText: req.body?.confirmationText }, req.user, req),
  }, HTTP_STATUS.OK)),
};

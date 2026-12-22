import { promotionService } from '../services/promotion.service.js';
import { advertisementService } from '../services/advertisement.service.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};
const via = (req) => (String(req.body?.via || '').toUpperCase() === 'PROMOTIONS' ? 'PROMOTIONS' : 'POPUP');
// Which scheduled time a popup was for ('' for a once-per-shop advertisement); its format is checked by the service
const occurrence = (req) => String(req.body?.occurrenceKey || '').slice(0, 32);

/** The signed-in shop's own promotions. The shop is always req.user; nothing about another shop is reachable. */
export const promotionController = {
  list: handle(async (req, res) => sendSuccess(res, 'Promotions', { items: await promotionService.list(req.user._id) })),
  popup: handle(async (req, res) => sendSuccess(res, 'Popup', await promotionService.popup(req.user._id, req.body?.visitId, {
    canShow: req.body?.canShow !== false,
  }))),
  view: handle(async (req, res) => sendSuccess(res, 'Recorded', await promotionService.view(req.user._id, req.params.id, via(req), occurrence(req)))),
  dismiss: handle(async (req, res) => sendSuccess(res, 'Recorded', await promotionService.dismiss(req.user._id, req.params.id, occurrence(req)))),
  click: handle(async (req, res) => sendSuccess(res, 'Recorded', await promotionService.click(req.user._id, req.params.id, via(req), occurrence(req)))),
};

/** Advertisement management in the Admin Panel (super_admin and admin only; enforced in admin.routes.js). */
export const advertisementController = {
  list: handle(async (req, res) => sendSuccess(res, 'Advertisements', await advertisementService.list(req.query))),
  get: handle(async (req, res) => sendSuccess(res, 'Advertisement', await advertisementService.get(req.params.id))),
  create: handle(async (req, res) => sendSuccess(
    res, 'Advertisement saved as a draft',
    await advertisementService.create(req.body || {}, req.notificationMedia || {}, req.adminUser, req),
    HTTP_STATUS.CREATED,
  )),
  update: handle(async (req, res) => sendSuccess(
    res, 'Advertisement saved',
    await advertisementService.update(req.params.id, req.body || {}, req.notificationMedia || {}, req.adminUser, req),
  )),
  activate: handle(async (req, res) => sendSuccess(res, 'Advertisement activated', await advertisementService.setStatus(req.params.id, 'activate', req.adminUser, req))),
  pause: handle(async (req, res) => sendSuccess(res, 'Advertisement paused', await advertisementService.setStatus(req.params.id, 'pause', req.adminUser, req))),
  end: handle(async (req, res) => sendSuccess(res, 'Advertisement ended', await advertisementService.setStatus(req.params.id, 'end', req.adminUser, req))),
  audience: handle(async (req, res) => sendSuccess(res, 'Targeted shops', await advertisementService.audience(req.body || {}))),
  places: handle(async (req, res) => sendSuccess(res, 'Places', await advertisementService.places())),
  analytics: handle(async (req, res) => sendSuccess(res, 'Advertisement figures', await advertisementService.analytics(req.params.id))),
};

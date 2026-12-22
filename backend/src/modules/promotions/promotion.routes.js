import { Router } from 'express';
import { protect } from '../../middlewares/auth.middleware.js';
import { requireActiveSubscription } from '../../middlewares/subscription.middleware.js';
import { promotionController } from './controllers/promotion.controller.js';
import { getMerchantUserFilter } from '../admin/services/admin.service.js';
import { AppError } from '../../utils/appError.js';
import { HTTP_STATUS } from '../../common/httpStatuses.js';

// Advertisements for the signed-in shop (Dashboard popup and the Promotions section of the bell).

const router = Router();

/** Shop accounts only: admin accounts are not shops and never receive advertisements. */
const shopOnly = (req, _res, next) => {
  const adminRoles = getMerchantUserFilter().role.$nin;
  if (!req.user || adminRoles.includes(req.user.role)) return next(new AppError('Promotions are for shop accounts.', HTTP_STATUS.FORBIDDEN));
  return next();
};

router.use(protect);
router.use(shopOnly);
router.use(requireActiveSubscription);

router.get('/', promotionController.list);
router.post('/popup', promotionController.popup);
router.post('/:id/view', promotionController.view);
router.post('/:id/dismiss', promotionController.dismiss);
router.post('/:id/click', promotionController.click);

export default router;

import { Router } from 'express';
import {
  adminLogin,
  refreshAdminToken,
  adminLogout,
  changeAdminPassword,
} from './controllers/adminAuth.controller.js';
import { requireAdminRole } from './middlewares/admin.middleware.js';

const router = Router();

router.post('/login', adminLogin);
router.post('/refresh', refreshAdminToken);
router.post('/logout', adminLogout);
// Any admin role may change their own password; it needs a valid access token like every admin action
router.post('/change-password', requireAdminRole(), changeAdminPassword);

export default router;

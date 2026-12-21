import { Router } from 'express';
import { protect } from '../../middlewares/auth.middleware.js';
import { requireAdminRole } from '../admin/middlewares/admin.middleware.js';
import {
  getPlans,
  getUserSubscription,
  validateCoupon,
  createRazorpayOrder,
  verifyPayment,
  checkPaymentOrderStatus,
  handleRazorpayWebhook,
  adminActivateSubscription,
  createCoupon,
  getAllCoupons,
  getCoupon,
  updateCoupon,
  setCouponStatus,
  getCouponUsage,
  requestFreeDemo,
  getDemoRequests,
  approveDemoRequest,
  rejectDemoRequest,
  getDemoRequest,
  getDemoAssignees,
  setDemoRequestStatus,
  assignDemoRequest,
  addDemoRequestNote,
} from './subscription.controller.js';

const router = Router();

// ============================================================================
// 1. PUBLIC ENDPOINTS
// ============================================================================

// Razorpay Webhook Handler (Cryptographically verified in controller via HMAC SHA-256 header)
router.post('/webhook', handleRazorpayWebhook);

// Public Pricing Plans (Unauthenticated or Authenticated)
router.get('/plans', getPlans);

// ============================================================================
// 2. ADMIN SUBSCRIPTION ENDPOINTS
// Strictly authorized: requires token signed with ADMIN_JWT_SECRET and verified
// database role in ['super_admin', 'admin', 'finance_admin'].
// Merchant tokens and unauthorized admin roles return 401/403.
// ============================================================================
const adminAuth = requireAdminRole(['super_admin', 'admin', 'finance_admin']);

router.post('/admin/activate', adminAuth, adminActivateSubscription);
router.post('/admin/coupons', adminAuth, createCoupon);
router.get('/admin/coupons', adminAuth, getAllCoupons);
router.get('/admin/coupons/:id', adminAuth, getCoupon);
router.patch('/admin/coupons/:id', adminAuth, updateCoupon);
router.patch('/admin/coupons/:id/status', adminAuth, setCouponStatus);
router.get('/admin/coupons/:id/usage', adminAuth, getCouponUsage);
router.get('/admin/demo-requests', adminAuth, getDemoRequests);
router.get('/admin/demo-requests/assignees', adminAuth, getDemoAssignees);
router.get('/admin/demo-requests/:id', adminAuth, getDemoRequest);
router.patch('/admin/demo-requests/:id/status', adminAuth, setDemoRequestStatus);
router.patch('/admin/demo-requests/:id/assign', adminAuth, assignDemoRequest);
router.post('/admin/demo-requests/:id/notes', adminAuth, addDemoRequestNote);
router.post('/admin/demo-requests/:id/approve', adminAuth, approveDemoRequest);
router.post('/admin/demo-requests/:id/reject', adminAuth, rejectDemoRequest);

// ============================================================================
// 3. MERCHANT SUBSCRIPTION ENDPOINTS
// Protected by standard merchant JWT authentication (protect middleware)
// ============================================================================
router.get('/my-subscription', protect, getUserSubscription);
router.post('/validate-coupon', protect, validateCoupon);
router.post('/create-razorpay-order', protect, createRazorpayOrder);
router.post('/verify-payment', protect, verifyPayment);
router.get('/check-order-status/:orderId', protect, checkPaymentOrderStatus);
router.post('/demo-request', protect, requestFreeDemo);

export default router;

import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../common/apiResponse.js';
import { HTTP_STATUS } from '../../common/httpStatuses.js';
import { subscriptionService } from './subscription.service.js';
import { couponService } from './coupon.service.js';
import { demoRequestService } from './demoRequest.service.js';

export const getPlans = asyncHandler(async (_req, res) => {
  const config = await subscriptionService.getSubscriptionConfig();
  return sendSuccess(
    res,
    'Subscription plans retrieved.',
    {
      isSubscriptionSystemActive: config.isSubscriptionSystemActive,
      plans: config.plans,
    },
    HTTP_STATUS.OK
  );
});

export const getUserSubscription = asyncHandler(async (req, res) => {
  const data = await subscriptionService.getUserSubscription(req.user._id, req.user);
  return sendSuccess(res, 'User subscription status retrieved.', data, HTTP_STATUS.OK);
});

export const validateCoupon = asyncHandler(async (req, res) => {
  const { code, planCode, price } = req.body || {};
  const result = await subscriptionService.validateCoupon(req.user._id, { code, planCode, price });
  return sendSuccess(res, 'Coupon validated.', result, HTTP_STATUS.OK);
});

export const createRazorpayOrder = asyncHandler(async (req, res) => {
  const orderData = await subscriptionService.createRazorpayOrder(req.user._id, req.body);
  return sendSuccess(res, 'Razorpay order created successfully.', orderData, HTTP_STATUS.CREATED);
});

export const verifyPayment = asyncHandler(async (req, res) => {
  const subscription = await subscriptionService.verifyAndActivateSubscription(req.user._id, req.body);
  return sendSuccess(res, 'Payment verified & subscription activated successfully.', { subscription }, HTTP_STATUS.OK);
});

export const handleRazorpayWebhook = asyncHandler(async (req, res) => {
  const signatureHeader = req.headers['x-razorpay-signature'];
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body));
  const result = await subscriptionService.handleRazorpayWebhook(rawBody, signatureHeader);
  return sendSuccess(res, 'Razorpay webhook processed successfully.', result, HTTP_STATUS.OK);
});

export const checkPaymentOrderStatus = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const result = await subscriptionService.checkPaymentOrderStatus(req.user._id, orderId);
  return sendSuccess(res, 'Payment status checked successfully.', result, HTTP_STATUS.OK);
});

export const adminActivateSubscription = asyncHandler(async (req, res) => {
  const subscription = await subscriptionService.adminActivateUserSubscription(req.user._id, req.body);
  return sendSuccess(res, 'Subscription manually activated by Admin.', { subscription }, HTTP_STATUS.OK);
});

export const createCoupon = asyncHandler(async (req, res) => {
  const coupon = await couponService.createCoupon(req.body, req.user, req);
  return sendSuccess(res, 'Coupon code created successfully.', { coupon }, HTTP_STATUS.CREATED);
});

export const getAllCoupons = asyncHandler(async (req, res) => {
  const result = await couponService.listCoupons(req.query);
  return sendSuccess(res, 'All coupons retrieved.', result, HTTP_STATUS.OK);
});

export const getCoupon = asyncHandler(async (req, res) => {
  const result = await couponService.getCoupon(req.params.id);
  return sendSuccess(res, 'Coupon retrieved.', result, HTTP_STATUS.OK);
});

export const updateCoupon = asyncHandler(async (req, res) => {
  const coupon = await couponService.updateCoupon(req.params.id, req.body, req.user, req);
  return sendSuccess(res, 'Coupon updated.', { coupon }, HTTP_STATUS.OK);
});

export const setCouponStatus = asyncHandler(async (req, res) => {
  const coupon = await couponService.setCouponActive(req.params.id, req.body?.isActive, req.user, req);
  return sendSuccess(res, coupon.isActive ? 'Coupon activated.' : 'Coupon deactivated.', { coupon }, HTTP_STATUS.OK);
});

export const getCouponUsage = asyncHandler(async (req, res) => {
  const result = await couponService.getCouponUsage(req.params.id, req.query);
  return sendSuccess(res, 'Coupon usage retrieved.', result, HTTP_STATUS.OK);
});

export const requestFreeDemo = asyncHandler(async (req, res) => {
  const demoRequest = await subscriptionService.requestFreeDemo(req.user._id, req.body);
  return sendSuccess(res, 'Free demo requested successfully.', { demoRequest }, HTTP_STATUS.CREATED);
});

export const getDemoRequests = asyncHandler(async (req, res) => {
  const result = await subscriptionService.getDemoRequests(req.query, req.user);
  return sendSuccess(res, 'Demo requests retrieved.', result, HTTP_STATUS.OK);
});

export const approveDemoRequest = asyncHandler(async (req, res) => {
  const demoRequest = await subscriptionService.approveDemoRequest(req.user, req.params.id, req.body || {}, req);
  return sendSuccess(res, 'Demo request approved & granted.', { demoRequest }, HTTP_STATUS.OK);
});

export const rejectDemoRequest = asyncHandler(async (req, res) => {
  const demoRequest = await subscriptionService.rejectDemoRequest(req.user, req.params.id, req.body || {}, req);
  return sendSuccess(res, 'Demo request rejected.', { demoRequest }, HTTP_STATUS.OK);
});

export const getDemoRequest = asyncHandler(async (req, res) => {
  const demoRequest = await demoRequestService.get(req.params.id);
  return sendSuccess(res, 'Demo request retrieved.', { demoRequest }, HTTP_STATUS.OK);
});

export const getDemoAssignees = asyncHandler(async (_req, res) => {
  const admins = await demoRequestService.assignees();
  return sendSuccess(res, 'Admins retrieved.', { admins }, HTTP_STATUS.OK);
});

export const setDemoRequestStatus = asyncHandler(async (req, res) => {
  const demoRequest = await demoRequestService.setStatus(req.params.id, req.body, req.user, req);
  return sendSuccess(res, 'Demo request status updated.', { demoRequest }, HTTP_STATUS.OK);
});

export const assignDemoRequest = asyncHandler(async (req, res) => {
  const demoRequest = await demoRequestService.assign(req.params.id, req.body, req.user, req);
  return sendSuccess(res, 'Demo request assignment updated.', { demoRequest }, HTTP_STATUS.OK);
});

export const addDemoRequestNote = asyncHandler(async (req, res) => {
  const demoRequest = await demoRequestService.addNote(req.params.id, req.body, req.user, req);
  return sendSuccess(res, 'Note added.', { demoRequest }, HTTP_STATUS.CREATED);
});

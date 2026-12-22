import { apiClient } from './apiClient';

export const subscriptionService = {
  getPlans: () => apiClient.get('/subscriptions/plans'),
  getMySubscription: () => apiClient.get('/subscriptions/my-subscription'),
  // The server prices the plan; only the plan code and the coupon code are sent
  validateCoupon: (code, planCode) => apiClient.post('/subscriptions/validate-coupon', { code, planCode }),
  createRazorpayOrder: (planCode, couponCode) =>
    apiClient.post('/subscriptions/create-razorpay-order', { planCode, couponCode }),
  verifyPayment: (payload) => apiClient.post('/subscriptions/verify-payment', payload),
  checkOrderStatus: (orderId) => apiClient.get(`/subscriptions/check-order-status/${orderId}`),
  adminActivate: (data) => apiClient.post('/subscriptions/admin/activate', data),
  createCoupon: (data) => apiClient.post('/subscriptions/admin/coupons', data),
  getCoupons: () => apiClient.get('/subscriptions/admin/coupons'),
  requestFreeDemo: (requestedPlan) => apiClient.post('/subscriptions/demo-request', { requestedPlan }),
};

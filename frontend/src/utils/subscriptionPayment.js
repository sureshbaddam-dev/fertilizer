// A Razorpay order this page started and whose result is not known yet (for example the user is in
// their UPI app). The subscription page stores it in sessionStorage and checks it for 15 minutes.
export const PENDING_ORDER_MS = 15 * 60 * 1000;

export function hasPendingOrder({ storage = globalThis.sessionStorage, now = Date.now() } = {}) {
  try {
    if (!storage.getItem('pending_razorpay_order_id')) return false;
    const startedAt = Number(storage.getItem('pending_razorpay_order_time'));
    return !startedAt || now - startedAt < PENDING_ORDER_MS;
  } catch {
    return false;
  }
}

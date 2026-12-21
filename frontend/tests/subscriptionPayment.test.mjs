import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PENDING_ORDER_MS, hasPendingOrder } from '../src/utils/subscriptionPayment.js';

const storageWith = (values) => ({ getItem: (k) => values[k] ?? null });
const NOW = 1_800_000_000_000;

test('an unanswered order holds back the idle screen for 15 minutes, as long as the page checks it', () => {
  const order = (time) => storageWith({ pending_razorpay_order_id: 'order_1', pending_razorpay_order_time: time });
  assert.equal(hasPendingOrder({ storage: order(String(NOW - 1000)), now: NOW }), true);
  assert.equal(hasPendingOrder({ storage: order(String(NOW - PENDING_ORDER_MS + 1)), now: NOW }), true);
  assert.equal(hasPendingOrder({ storage: order(String(NOW - PENDING_ORDER_MS)), now: NOW }), false);
  assert.equal(hasPendingOrder({ storage: order(undefined), now: NOW }), true, 'the page still checks an order without a time');
});

test('no order, or blocked storage: the idle screen works normally', () => {
  assert.equal(hasPendingOrder({ storage: storageWith({}), now: NOW }), false);
  assert.equal(hasPendingOrder({ storage: { getItem: () => { throw new Error('blocked'); } }, now: NOW }), false);
});

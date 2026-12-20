import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BILL_SAVE_FAILED_MESSAGE, billSaveErrorToast, getBillSaveError } from '../src/utils/apiError.js';

const RETRYABLE =
  'This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.';

test('a server failure shows one plain sentence and the reference ID, never the database text', () => {
  const err = { success: false, statusCode: 500, message: RETRYABLE, requestId: 'abc12345-def6' };
  assert.deepEqual(getBillSaveError(err), { message: BILL_SAVE_FAILED_MESSAGE, requestId: 'abc12345-def6' });
  assert.deepEqual(billSaveErrorToast(err), [BILL_SAVE_FAILED_MESSAGE, { description: 'Reference: abc12345-def6' }]);
});

test('database wording is hidden even when it arrives with a 4xx status', () => {
  assert.equal(getBillSaveError({ statusCode: 400, message: RETRYABLE }).message, BILL_SAVE_FAILED_MESSAGE);
  assert.equal(getBillSaveError({ statusCode: 409, message: 'E11000 duplicate key error collection' }).message, BILL_SAVE_FAILED_MESSAGE);
});

test('a shop-level problem (4xx) keeps its own message', () => {
  const err = { statusCode: 400, message: 'Insufficient stock for "Urea 45kg".' };
  assert.deepEqual(getBillSaveError(err), { message: 'Insufficient stock for "Urea 45kg".', requestId: null });
});

test('network errors and unknown throws fall back to the plain sentence without a reference', () => {
  assert.deepEqual(billSaveErrorToast(new Error('Network Error')), [BILL_SAVE_FAILED_MESSAGE, undefined]);
  assert.deepEqual(billSaveErrorToast(undefined), [BILL_SAVE_FAILED_MESSAGE, undefined]);
});

test('a malformed request ID is not shown', () => {
  assert.equal(getBillSaveError({ statusCode: 500, requestId: '<script>' }).requestId, null);
});

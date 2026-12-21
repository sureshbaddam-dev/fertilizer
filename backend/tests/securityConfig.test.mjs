import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/testEnv.mjs';

const { validateEnv } = await import('../src/config/env.config.js');
const { escapeHtml } = await import('../../frontend/src/utils/escapeHtml.js');

const withEnv = (changes, fn) => {
  const saved = {};
  for (const key of Object.keys(changes)) saved[key] = process.env[key];
  Object.assign(process.env, changes);
  for (const [key, value] of Object.entries(changes)) if (value === undefined) delete process.env[key];
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};
const strong = (c) => c.repeat(40);
const production = {
  NODE_ENV: 'production',
  APP_ENV: 'production',
  JWT_SECRET: strong('a'),
  JWT_REFRESH_SECRET: strong('b'),
  ADMIN_JWT_SECRET: strong('c'),
  CSRF_SECRET: strong('d'),
  ADMIN_PASSWORD_HASH: '$2b$10$abc',
  ADMIN_USERNAME: 'owner.admin',
  MAIN_MONGODB_URI: 'mongodb+srv://example.invalid/db',
  APP_BASE_URL: 'https://vedixaerp.com',
  ALLOWED_ORIGINS: 'https://vedixaerp.com,https://www.vedixaerp.com',
  RAZORPAY_WEBHOOK_SECRET: 'a-long-real-webhook-secret',
};

test('production starts only with all required, strong and separate secrets', () => {
  withEnv(production, () => assert.doesNotThrow(validateEnv));
  for (const [change, message] of [
    [{ CSRF_SECRET: undefined }, /CSRF_SECRET/],
    [{ CSRF_SECRET: 'short' }, /CSRF_SECRET \(must be at least 32/],
    [{ ADMIN_JWT_SECRET: strong('a') }, /must all be different/],
    [{ ALLOWED_ORIGINS: '*' }, /ALLOWED_ORIGINS/],
    [{ ALLOWED_ORIGINS: 'http://vedixaerp.com' }, /ALLOWED_ORIGINS/],
    [{ APP_BASE_URL: undefined }, /APP_BASE_URL/],
    [{ ADMIN_USERNAME: undefined }, /ADMIN_USERNAME/],
    [{ MAIN_MONGODB_URI: undefined, MONGO_URI: undefined }, /MAIN_MONGODB_URI/],
    [{ MAIN_MONGODB_URI: '  ', MONGO_URI: '' }, /MAIN_MONGODB_URI/],
    [{ RAZORPAY_WEBHOOK_SECRET: 'dev_placeholder' }, /RAZORPAY_WEBHOOK_SECRET/],
  ]) {
    withEnv({ ...production, ...change }, () => assert.throws(validateEnv, message, JSON.stringify(change)));
  }
});

test('production accepts MONGO_URI in place of MAIN_MONGODB_URI, as the database connection does', () => {
  withEnv({ ...production, MAIN_MONGODB_URI: undefined, MONGO_URI: 'mongodb+srv://example.invalid/db' }, () =>
    assert.doesNotThrow(validateEnv));
});

test('no built-in CSRF secret: tokens cannot be made without a configured secret', async () => {
  const csrf = await import('../src/utils/csrf.utils.js');
  withEnv({ CSRF_SECRET: undefined, JWT_SECRET: '' }, () => assert.throws(csrf.generateSignedCsrfToken, /must be configured/));
  const token = withEnv({ CSRF_SECRET: strong('x') }, () => csrf.generateSignedCsrfToken());
  assert.equal(withEnv({ CSRF_SECRET: strong('x') }, () => csrf.verifySignedCsrfToken(token)), true);
  assert.equal(withEnv({ CSRF_SECRET: strong('y') }, () => csrf.verifySignedCsrfToken(token)), false);
});

test('printed documents escape every text value', async () => {
  const hostile = `<img src=x onerror="alert(1)"> & 'quote'`;
  assert.equal(escapeHtml(hostile), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;quote&#39;');
  const { buildCreditNoteHtml } = await import('../../frontend/src/utils/creditNotePrint.js');
  const { buildInvoiceHtml } = await import('../../frontend/src/utils/invoicePrintHelper.js');
  const shop = { shopName: hostile, gstNumber: hostile, mobile: hostile, address: hostile };
  const item = { productName: hostile, quantity: 1, unitName: hostile, unitPrice: 10, lineTotal: 10, totalAmount: 10, hsnCode: hostile };
  const invoiceHtml = buildInvoiceHtml({ invoiceNumber: hostile, customerName: hostile, customerMobile: hostile, customerAddress: hostile, paymentMode: hostile, items: [item], totalAmount: 10 }, shop);
  const creditNoteHtml = buildCreditNoteHtml({ creditNoteNumber: hostile, invoiceNumber: hostile, customerName: hostile, reason: hostile, date: new Date(), items: [item] }, shop);
  for (const html of [invoiceHtml, creditNoteHtml]) {
    assert.ok(!html.includes('<img'), 'no injected element');
    assert.ok(!html.includes('onerror="'), 'no injected attribute');
    assert.ok(html.includes('&lt;img'), 'text shown as text');
  }
});

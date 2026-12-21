// What the billing screen receives when saving a bill fails, through the real app and route.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { MongoServerError } = await import('mongodb');

const RETRYABLE = 'This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.';
let server;
let shop;
let api;
let product;

before(async () => {
  await connectTestDb();
  server = await startServer();
  shop = await createShop('Bill errors');
  api = await server.signIn(shop.user);
  product = await shop.product('DAP 50kg');
  await shop.buy(product, 5);
});
after(async () => {
  await server.close();
  await closeTestDb();
});

const body = (qty, idempotencyKey) => ({
  idempotencyKey, customerName: 'Walk-in', customerMobile: '', paidAmount: qty * 100,
  items: [{ productId: String(product._id), qty, price: 100, gstRate: 0 }],
});
const count = () => mongoose.model('SalesInvoice').countDocuments({ userId: shop.userId });

test('a database failure while saving: 500, a generic message and a request ID; no database text; nothing saved', async () => {
  const real = salesInvoiceService.createInvoice;
  salesInvoiceService.createInvoice = async () => {
    throw new MongoServerError({ message: RETRYABLE, errmsg: RETRYABLE, originalError: new MongoServerError({ message: 'Cannot write to a capped collection', code: 20 }) });
  };
  try {
    const res = await api('POST', '/invoices', body(1, 'err-key-1'));
    assert.equal(res.status, 500);
    assert.match(res.json.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(res.headers.get('x-request-id'), res.json.requestId);
    for (const leak of ['MongoDB', 'retryWrites', 'retryable', 'capped', 'stack']) assert.ok(!res.text.includes(leak), `leaked "${leak}": ${res.text}`);
  } finally {
    salesInvoiceService.createInvoice = real;
  }
  assert.equal(await count(), 0);
  // The same bill sent again (same key) is saved once
  const ok = await api('POST', '/invoices', body(1, 'err-key-1'));
  const again = await api('POST', '/invoices', body(1, 'err-key-1'));
  assert.equal(ok.status, 201);
  assert.equal(again.json.data.invoice._id, ok.json.data.invoice._id);
  assert.equal(await count(), 1);
});

test('a shop-level problem keeps its own message (and a request ID)', async () => {
  const res = await api('POST', '/invoices', body(50, 'err-key-2'));
  assert.ok(res.status >= 400 && res.status < 500, `status ${res.status}`);
  assert.match(res.json.message, /stock/i);
  assert.ok(res.json.requestId);
});

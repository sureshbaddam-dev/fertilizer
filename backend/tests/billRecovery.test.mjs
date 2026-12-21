// A recovered bill must never become a second bill: the website asks whether an earlier save attempt
// went through before it saves again.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { default: app } = await import('../src/app.js');
const { generateAccessToken } = await import('../src/utils/jwt.utils.js');
const { UserSubscription } = await import('../src/modules/subscription/userSubscription.model.js');
let shop; let other; let server; let base;
before(async () => {
  await connectTestDb();
  shop = await createShop('Recovery');
  other = await createShop('Other');
  for (const s of [shop, other]) {
    await UserSubscription.updateOne({ userId: s.userId }, { $setOnInsert: { planCode: 'T', planName: 'Test', subscriptionType: 'PAID', status: 'ACTIVE', expiryDate: new Date(Date.now() + 1e9) } }, { upsert: true });
  }
  server = http.createServer(app);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(async () => { server?.close(); await closeTestDb(); });

const bill = async (s, idempotencyKey) => {
  const p = await s.product(`P${Math.random()}`);
  await s.buy(p, 10);
  return (await salesInvoiceService.createInvoice({ idempotencyKey, customerName: 'G', customerMobile: '9', paidAmount: 0, items: [{ productId: String(p._id), qty: 1, price: 100, gstRate: 0 }] }, s.userId)).invoice;
};
const count = () => mongoose.model('SalesInvoice').countDocuments({ userId: shop.userId });

test('a saved attempt is found with its bill number; an unknown one is not; looking changes nothing', async () => {
  const invoice = await bill(shop, 'IDEMP-1-abc');
  const before = await count();
  const found = await salesInvoiceService.findSaveAttempt('IDEMP-1-abc', shop.userId);
  assert.deepEqual([found.saved, found.invoice.invoiceNumber, found.invoice.totalAmount], [true, invoice.invoiceNumber, 100]);
  assert.deepEqual(await salesInvoiceService.findSaveAttempt('IDEMP-unknown', shop.userId), { saved: false, invoice: null });
  assert.deepEqual(await salesInvoiceService.findSaveAttempt('', shop.userId), { saved: false, invoice: null });
  assert.equal(await count(), before);
});

test('a cancelled bill still counts as saved', async () => {
  const invoice = await bill(shop, 'IDEMP-2-abc');
  await salesInvoiceService.cancelInvoice(String(invoice._id), shop.userId, 'test');
  assert.equal((await salesInvoiceService.findSaveAttempt('IDEMP-2-abc', shop.userId)).saved, true);
});

test('another shop cannot see the attempt', async () => {
  await bill(shop, 'IDEMP-3-abc');
  assert.deepEqual(await salesInvoiceService.findSaveAttempt('IDEMP-3-abc', other.userId), { saved: false, invoice: null });
});

test('over HTTP: needs a login, and returns only the bill number, amount, customer name and date', async () => {
  await bill(shop, 'IDEMP-4-abc');
  assert.equal((await fetch(`${base}/invoices/attempts/IDEMP-4-abc`)).status, 401);
  const token = generateAccessToken(shop.userId, shop.user.role);
  const res = await fetch(`${base}/invoices/attempts/IDEMP-4-abc`, { headers: { authorization: `Bearer ${token}` } });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.data.saved, true);
  assert.deepEqual(Object.keys(body.data.invoice).sort(), ['_id', 'createdAt', 'customerName', 'invoiceNumber', 'totalAmount']);
});

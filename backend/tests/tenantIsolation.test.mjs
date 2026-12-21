import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { supplierService } = await import('../src/modules/suppliers/services/supplier.service.js');
const { productService } = await import('../src/modules/products/services/product.service.js');
const { purchaseReturnService } = await import('../src/modules/purchases/services/purchaseReturn.service.js');
const { supportService } = await import('../src/modules/support/support.service.js');
const { pushNotificationService } = await import('../src/modules/notifications/services/pushNotification.service.js');
const { productRepository } = await import('../src/modules/products/repositories/product.repository.js');
const { categoryRepository } = await import('../src/modules/masters/repositories/category.repository.js');
const { purchaseRepository } = await import('../src/modules/purchases/repositories/purchase.repository.js');

const { EJSON } = mongoose.mongo.BSON;
const model = (name) => mongoose.model(name);
const MARK = 'SECRETB';
let server, a, b, asA, asB;

const fullShop = async (name) => {
  const s = await createShop(name);
  const product = await s.product(`${name} Urea`);
  const purchase = await s.buy(product, 100, { purchase: { notes: `${name} note`, supplierInvoiceNumber: `${name}-77` } });
  const customer = await s.customer(`${name} farmer`);
  const invoice = await s.sell(product, 5, { customerId: String(customer._id), customerName: customer.name, customerMobile: customer.mobile, paidAmount: 100 });
  const payment = await customerService.recordPayment(customer._id, { amount: 50, invoiceId: String(invoice._id), notes: `${name} pay` }, s.userId);
  const supplierPayment = await supplierService.recordSupplierPayment(String(s.supplier._id), { amount: 10, notes: `${name} pay` }, s.userId);
  const opening = await productService.addOpeningStock({ productId: String(product._id), quantity: 10, purchaseRate: 5, supplierId: String(s.supplier._id) }, s.userId);
  await productService.recordDamagedStock({ productId: String(product._id), quantity: 1, reason: `${name} torn` }, s.userId);
  const ret = await purchaseReturnService.processSupplierReturn({ productId: String(product._id), purchaseId: String(purchase.purchase._id), quantity: 2 }, s.userId);
  const company = await model('Company').create({ userId: s.userId, name: `${name} company` });
  const ticket = await supportService.createTicket(s.userId, { subject: `${name} ticket`, description: 'x', category: 'OTHER' }).catch(() => null);
  return {
    ...s, product, purchase: purchase.purchase, customer, invoice, payment, supplierPayment, company, ticket,
    openingBatch: opening.batch, batch: await model('ProductBatch').findOne({ userId: s.userId, isOpeningStock: false }),
    ret: await model('PurchaseReturn').findOne({ userId: s.userId }), processed: ret,
  };
};
const dumpShop = async (shop) => {
  const out = {};
  for (const c of await mongoose.connection.db.collections()) {
    const docs = await c.find({ $or: [{ userId: shop.userId }, { _id: shop.userId }] }).sort({ _id: 1 }).toArray();
    if (docs.length) out[c.collectionName] = docs.map((d) => EJSON.stringify(d));
  }
  return out;
};

before(async () => {
  await connectTestDb();
  server = await startServer();
  [a, b] = [await fullShop('OWNA'), await fullShop(MARK)];
  [asA, asB] = [await server.signIn(a.user), await server.signIn(b.user)];
});
after(async () => {
  await server.close();
  await closeTestDb();
});

test("no route gives shop A access to shop B's records", async () => {
  const expected = await dumpShop(b);
  const line = { qty: 1, price: 100, gstRate: 0 };
  const buy = (extra) => ({ supplierId: a.supplier._id, items: [{ productId: a.product._id, quantity: 1, purchaseRate: 5, sellingPrice: 9 }], ...extra });
  const newProduct = (extra) => ({ name: `N${Math.random()}`, brandId: a.brand._id, categoryId: a.category._id, defaultUnitId: a.unit._id, ...extra });
  const attempts = [
    ['GET', `/customers/${b.customer._id}`],
    ['PUT', `/customers/${b.customer._id}`, { name: 'hacked' }],
    ['DELETE', `/customers/${b.customer._id}`],
    ['POST', `/customers/${b.customer._id}/payments`, { amount: 1 }],
    ['POST', `/customers/${a.customer._id}/payments`, { amount: 1, invoiceId: b.invoice._id }],
    ['PUT', `/customers/payments/${b.payment._id}`, { amount: 1 }],
    ['DELETE', `/customers/payments/${b.payment._id}`],
    ['POST', `/customers/${b.customer._id}/notes`, { text: 'x' }],
    ['POST', `/customers/${b.customer._id}/documents`, { name: 'x', url: 'https://x.test/x.png' }],
    ['GET', `/invoices/${b.invoice._id}`],
    ['PUT', `/invoices/${b.invoice._id}`, { notes: 'x' }],
    ['POST', `/invoices/${b.invoice._id}/cancel`, { reason: 'x' }],
    ['DELETE', `/invoices/${b.invoice._id}`],
    ['POST', `/invoices/${b.invoice._id}/restore`],
    ['POST', '/invoices', { customerName: 'G', items: [{ ...line, productId: b.product._id }] }],
    ['POST', '/invoices', { customerId: b.customer._id, items: [{ ...line, productId: a.product._id }] }],
    ['GET', `/products/${b.product._id}`],
    ['GET', `/products/${b.product._id}/history`],
    ['PUT', `/products/${b.product._id}`, { name: 'x' }],
    ['PUT', `/products/${a.product._id}`, { brandId: b.brand._id }],
    ['PUT', `/products/${a.product._id}`, { categoryId: b.category._id }],
    ['PUT', `/products/${a.product._id}`, { defaultUnitId: b.unit._id }],
    ['POST', '/products', newProduct({ brandId: b.brand._id })],
    ['POST', '/products', newProduct({ categoryId: b.category._id })],
    ['POST', '/products', newProduct({ defaultUnitId: b.unit._id })],
    ['PATCH', `/products/${b.product._id}/deactivate`],
    ['PATCH', `/products/${b.product._id}/activate`],
    ['DELETE', `/products/${b.product._id}`],
    ['PATCH', `/products/batches/${b.batch._id}`, { sellingPrice: 1 }],
    ['POST', '/products/damaged-stock', { productId: b.product._id, quantity: 1 }],
    ['POST', '/products/damaged-stock', { productId: b.product._id, quantity: 1, userId: b.userId }],
    ['POST', '/products/opening-stock', { productId: b.product._id, quantity: 1 }],
    ['POST', '/products/opening-stock', { productId: a.product._id, quantity: 1, supplierId: b.supplier._id }],
    ['PUT', `/products/opening-stock/${b.openingBatch._id}`, { quantity: 1 }],
    ['DELETE', `/products/opening-stock/${b.openingBatch._id}`],
    ['GET', `/purchases/${b.purchase._id}`],
    ['DELETE', `/purchases/${b.purchase._id}`, { confirmation: 'DELETE' }],
    ['POST', `/purchases/${b.purchase._id}/restore`],
    ['POST', '/purchases', buy({ supplierId: b.supplier._id })],
    ['POST', '/purchases', buy({ items: [{ productId: b.product._id, quantity: 1, purchaseRate: 5 }] })],
    ['POST', '/purchases/supplier-return', { productId: b.product._id, quantity: 1 }],
    ['POST', '/purchases/supplier-return', { productId: a.product._id, purchaseId: b.purchase._id, quantity: 1 }],
    ['POST', '/purchases/supplier-return', { productId: a.product._id, supplierId: b.supplier._id, quantity: 1 }],
    ['GET', `/purchases/supplier-return/${b.ret._id}`],
    ['GET', `/purchases/supplier-return/purchase-history?productId=${b.product._id}`],
    ['PUT', `/purchases/supplier-return/${b.ret._id}`, { quantity: 1 }],
    ['POST', `/purchases/supplier-return/${b.ret._id}/refund`, { amount: 1 }],
    ['GET', `/suppliers/${b.supplier._id}`],
    ['PUT', `/suppliers/${b.supplier._id}`, { name: 'x' }],
    ['GET', `/suppliers/${b.supplier._id}/ledger`],
    ['POST', `/suppliers/${b.supplier._id}/payments`, { amount: 1 }],
    ['POST', `/suppliers/${a.supplier._id}/payments`, { amount: 1, purchaseId: b.purchase._id }],
    ['DELETE', `/suppliers/payments/${b.supplierPayment._id}`, { confirmation: 'DELETE' }],
    ['POST', `/suppliers/payments/${b.supplierPayment._id}/restore`],
    ['PATCH', `/suppliers/${b.supplier._id}/deactivate`],
    ['PATCH', `/suppliers/${b.supplier._id}/activate`],
    ['DELETE', `/suppliers/${b.supplier._id}`],
    ['POST', '/masters/brands', { name: 'Nb', companyId: b.company._id }],
    ['PUT', `/masters/brands/${a.brand._id}`, { companyId: b.company._id }],
    ...['brands', 'categories', 'units'].flatMap((type) => {
      const id = { brands: b.brand, categories: b.category, units: b.unit }[type]._id;
      return [
        ['GET', `/masters/${type}/${id}`],
        ['PUT', `/masters/${type}/${id}`, { name: 'hacked', shortName: 'h' }],
        ['PATCH', `/masters/${type}/${id}/deactivate`],
        ['PATCH', `/masters/${type}/${id}/activate`],
        ['DELETE', `/masters/${type}/${id}`],
      ];
    }),
    ...(b.ticket ? [
      ['GET', `/support/tickets/${b.ticket._id}`],
      ['GET', `/support/tickets/${b.ticket.ticketId}`],
      ['POST', `/support/tickets/${b.ticket._id}/reply`, { message: 'x' }],
      ['POST', `/support/tickets/${b.ticket._id}/reopen`, { reason: 'x' }],
    ] : []),
  ];
  const accepted = [];
  for (const [method, path, body] of attempts) {
    const res = await asA(method, path, body);
    // 401 would mean the request never reached the ownership check
    if (![400, 403, 404].includes(res.status) || res.text.includes(MARK)) accepted.push(`${method} ${path} ${JSON.stringify(body || '')} -> ${res.status} ${res.text.slice(0, 120)}`);
  }
  assert.deepEqual(accepted, []);
  assert.deepEqual(await dumpShop(b), expected);
  console.log(`# ${attempts.length} cross-shop attempts refused`);
});

test('lists, searches, dashboard and reports of shop A never contain data of shop B', async () => {
  const paths = [
    '/customers', `/customers?search=${MARK}`, '/customers/general', '/customers/suggestions', '/invoices', `/invoices?search=${MARK}`,
    '/invoices/reports/gst-summary', '/products', `/products?search=${MARK}`, `/products?brandId=${b.brand._id}`, '/products/top-selling',
    '/products/stock-adjustments', `/products/stock-adjustments?productId=${b.product._id}`, `/products/stock-adjustments?supplierId=${b.supplier._id}`,
    '/products/opening-stock', `/products/opening-stock?productId=${b.product._id}`, '/purchases', '/purchases/deleted', `/purchases?supplierId=${b.supplier._id}`,
    '/purchases/supplier-return', `/purchases/supplier-return/purchase-history?productId=${a.product._id}`, '/suppliers', `/suppliers?search=${MARK}`,
    `/suppliers/${a.supplier._id}/ledger`, '/masters/brands', '/masters/categories', '/masters/units', '/dashboard/summary', '/dashboard/overview',
    '/dashboard/notifications', '/reports/bi-analytics', '/settings/profile', '/settings/shop-discount', '/support/tickets',
  ];
  for (const path of paths) {
    const res = await asA('GET', path);
    assert.equal(res.status, 200, `${path} ${res.status} ${res.text.slice(0, 200)}`);
    assert.ok(!res.text.includes(MARK), `${path} leaks`);
  }
});

test('links to another shop saved before the fix no longer show its data', async () => {
  await model('SupplierLedger').create({ userId: a.userId, supplierId: a.supplier._id, purchaseId: b.purchase._id, transactionType: 'PAYMENT', paidAmount: 1, runningBalance: 0, referenceNumber: 'OLD', date: new Date() });
  await model('ProductBatch').updateOne({ _id: a.openingBatch._id }, { supplierId: b.supplier._id });
  await model('StockLedger').updateMany({ userId: a.userId }, { supplierId: b.supplier._id });
  for (const path of [`/suppliers/${a.supplier._id}/ledger`, '/products/opening-stock', '/products/stock-adjustments']) {
    const res = await asA('GET', path);
    assert.equal(res.status, 200, path);
    assert.ok(!res.text.includes(MARK), `${path} leaks`);
  }
});

test('calls without a userId are refused instead of reading every shop', async () => {
  const id = String(b.product._id);
  const calls = {
    deactivateProduct: () => productService.deactivateProduct(id),
    restoreProduct: () => productService.restoreProduct(id),
    getStockAdjustments: () => productService.getStockAdjustments({}),
    reconcileProductBatches: () => productService.reconcileProductBatches(id),
    recordDamagedStock: () => productService.recordDamagedStock({ productId: id, quantity: 1, userId: b.userId }),
    findById: () => productRepository.findById(id),
    findAll: () => productRepository.findAll({}),
    findActive: () => productRepository.findActive(),
    findOne: () => productRepository.findOne({ name: 'x' }),
    count: () => productRepository.count(),
    update: () => productRepository.update(id, { name: 'x' }),
    softDelete: () => productRepository.softDelete(id),
    restore: () => productRepository.restore(id),
    toggleStatus: () => productRepository.toggleStatus(id),
    findAllPopulated: () => productRepository.findAllPopulated(),
    findByIdPopulated: () => productRepository.findByIdPopulated(id),
    incrementStock: () => productRepository.incrementStock(id, 1),
    findBatch: () => productRepository.findBatch(id, 'x'),
    findBatchesByProduct: () => productRepository.findBatchesByProduct(id),
    upsertBatch: () => productRepository.upsertBatch({ productId: id, batchNumber: 'x' }),
    categoryByName: () => categoryRepository.findByName('Fertilizers'),
    categoryBySlug: () => categoryRepository.findBySlug('fertilizers'),
    purchases: () => purchaseRepository.findAll(),
    purchaseCount: () => purchaseRepository.count(),
    purchaseById: () => purchaseRepository.findByIdPopulated(String(b.purchase._id)),
    ticket: () => supportService.getTicketById(undefined, String(b.ticket?._id || b.userId)),
  };
  for (const [name, call] of Object.entries(calls)) {
    await assert.rejects(call, (err) => err.statusCode === 401, name);
  }
});

test("one user cannot remove another user's push subscription; balances cannot be set from outside", async () => {
  const endpoint = 'https://push.example.test/b';
  await pushNotificationService.saveSubscription(b.userId, { endpoint, keys: { p256dh: 'x', auth: 'y' } });
  await pushNotificationService.removeSubscription(a.userId, endpoint);
  assert.equal(await model('PushSubscription').countDocuments({ endpoint }), 1);
  await pushNotificationService.removeSubscription(b.userId, endpoint);
  assert.equal(await model('PushSubscription').countDocuments({ endpoint }), 0);

  const res = await asA('POST', '/suppliers', { name: 'New', mobile: '9123456789', companyName: 'Co', gstin: 'abc', outstandingBalance: -50000, userId: b.userId });
  assert.equal(res.status, 201);
  const saved = await model('Supplier').findOne({ name: 'New' }).lean();
  assert.deepEqual([String(saved.userId), saved.outstandingBalance, saved.companyName, saved.gstin], [String(a.userId), 0, 'Co', 'ABC']);
});

test('the owner can still do all of this with their own records', async () => {
  const ok = async (...args) => {
    const res = await asB(...args);
    assert.ok(res.status < 300, `${args[0]} ${args[1]} -> ${res.status} ${res.text.slice(0, 200)}`);
    return res;
  };
  const ledger = await supplierService.getSupplierLedger(String(b.supplier._id), {}, b.userId);
  assert.match(JSON.stringify(ledger), new RegExp(`"supplierInvoiceNumber":"${MARK}-77"`));
  await ok('GET', `/suppliers/${b.supplier._id}/ledger`);
  assert.match((await ok('GET', '/purchases')).text, new RegExp(`${MARK} supplier`));
  assert.match((await ok('GET', '/products/opening-stock')).text, new RegExp(`${MARK} supplier`));
  assert.match((await ok('GET', '/products/stock-adjustments')).text, new RegExp(`${MARK} supplier`));
  assert.match((await ok('GET', `/purchases/${b.purchase._id}`)).text, new RegExp(`${MARK} supplier`));
  await ok('GET', `/products/${b.product._id}/history`);
  await ok('POST', `/suppliers/${b.supplier._id}/payments`, { amount: 20, purchaseId: b.purchase._id });
  assert.equal((await model('Purchase').findById(b.purchase._id)).paidAmount, 20);
  await ok('POST', '/products/opening-stock', { productId: b.product._id, quantity: 3, supplierId: b.supplier._id });
  await ok('POST', '/products/damaged-stock', { productId: b.product._id, quantity: 1 });
  await ok('PUT', `/masters/brands/${b.brand._id}`, { companyId: b.company._id });
  await ok('PATCH', `/products/${b.product._id}/deactivate`);
  await ok('PATCH', `/products/${b.product._id}/activate`);
  await ok('GET', '/dashboard/overview');
  await ok('GET', '/reports/bi-analytics');
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { User } = await import('../src/modules/auth/user.model.js');
const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { Customer } = await import('../src/modules/customers/models/customer.model.js');
const { CustomerPayment } = await import('../src/modules/customers/models/customerPayment.model.js');
const { SalesInvoice } = await import('../src/modules/sales/models/salesInvoice.model.js');
const { StockLedger } = await import('../src/modules/purchases/models/stockLedger.model.js');
const { ProductBatch } = await import('../src/modules/products/models/productBatch.model.js');
const { Product } = await import('../src/modules/products/models/product.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { collectionsFor } = await import('../src/modules/admin/services/backupCollections.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { getBackupDbConnection } = await import('../src/config/backupDb.config.js');
const { getBackupModels } = await import('../src/modules/admin/models/backupAtlas.model.js');
const { getRestoreHistoryModel } = await import('../src/modules/admin/models/restoreAtlas.model.js');

const { ObjectId } = mongoose.Types;
const SHOP_MODELS = Object.fromEntries(collectionsFor('x').filter((c) => c.name !== 'users').map((c) => [c.name, c.model]));
// The business data a restore adds to any shop (account data is only restored into the backup's own shop)
const BUSINESS = ['companies', 'brands', 'categories', 'units', 'customers', 'suppliers', 'products', 'purchases', 'productBatches', 'purchaseItems', 'purchaseReturns', 'salesInvoices', 'salesReturns', 'customerPayments', 'supplierLedgers', 'stockLedgers', 'invoiceCounters', 'shopDiscounts'];
// Figures a restore keeps in line with the records it adds
const DERIVED = new Set(['outstandingBalance', 'totalPurchases', 'totalPaid', 'advanceBalance', 'totalStock', 'currentStock', 'seq', 'updatedAt', '__v']);

let server;
let superAdmin; let admin; let support;
let S; let shopBackupId;
const sourceIds = {};

const records = async (userId, names = BUSINESS) => {
  const out = {};
  for (const name of names) out[name] = await SHOP_MODELS[name].collection.find({ userId: new ObjectId(String(userId)) }).sort({ _id: 1 }).toArray();
  return out;
};
const countOf = (snap) => Object.fromEntries(Object.entries(snap).map(([k, v]) => [k, v.length]));
const withoutDerived = (doc) => JSON.parse(JSON.stringify(doc, (k, v) => (DERIVED.has(k) ? undefined : v)));
const objectIdsIn = (value, out = [], key = '') => {
  if (value instanceof ObjectId) { if (key !== '_id') out.push(String(value)); return out; }
  if (Array.isArray(value)) { value.forEach((v) => objectIdsIn(v, out, key)); return out; }
  if (value && typeof value === 'object' && !(value instanceof Date)) for (const [k, v] of Object.entries(value)) objectIdsIn(v, out, k);
  return out;
};
const embedded = (value, out = new Set(), top = true) => {
  if (Array.isArray(value)) { value.forEach((v) => embedded(v, out, false)); return out; }
  if (value && typeof value === 'object' && !(value instanceof ObjectId) && !(value instanceof Date)) {
    if (!top && value._id instanceof ObjectId) out.add(String(value._id));
    Object.entries(value).forEach(([k, v]) => k !== '_id' && embedded(v, out, false));
  }
  return out;
};
/** References in a shop's records that lead to another shop's data or account. Must always be empty. */
const foreignReferences = async (userId) => {
  const snap = await records(userId, Object.keys(SHOP_MODELS));
  const owned = new Set([String(userId)]);
  for (const docs of Object.values(snap)) for (const d of docs) { owned.add(String(d._id)); embedded(d).forEach((id) => owned.add(id)); }
  const foreign = [];
  for (const [name, docs] of Object.entries(snap)) {
    for (const d of docs) {
      for (const id of objectIdsIn(d)) {
        if (owned.has(id)) continue;
        const shopUser = await User.findOne({ _id: id, role: { $in: ['owner', 'staff'] } }, '_id').lean();
        let otherRecord = null;
        for (const M of Object.values(SHOP_MODELS)) otherRecord ||= await M.collection.findOne({ _id: new ObjectId(id) }, { projection: { userId: 1 } });
        if (shopUser || otherRecord) foreign.push(`${name} ${d._id} -> ${id}`);
      }
    }
  }
  return foreign;
};
const emptyShop = async (ownerName, shopName) => {
  const n = Math.floor(Math.random() * 1e8);
  const user = await User.create({ ownerName, mobile: `95${String(n).padStart(8, '0')}`, email: `${n}@empty.example.test`, emailVerified: true });
  await ShopSettings.create({ userId: user._id, shopName });
  return user;
};
const preview = (backupId, body, caller = superAdmin) => caller('POST', `/admin/backups/${backupId}/shop-restore/preview`, body);
const restore = async (backupId, body) => {
  const p = await preview(backupId, body);
  assert.equal(p.status, 200, p.text);
  const res = await superAdmin('POST', `/admin/backups/${backupId}/shop-restore/execute`, { ...body, confirmationText: 'RESTORE', planHash: p.data.planHash });
  assert.equal(res.status, 200, res.text);
  return { plan: p.data, result: res.data };
};
const row = (plan, name) => plan.collections.find((c) => c.collection === name) || { totalInBackup: 0, existing: 0, toAdd: 0, conflicts: 0, unresolved: 0, skipped: 0 };

before(async () => {
  await connectTestDb();
  for (const c of await (await getBackupDbConnection()).db.collections()) await c.deleteMany({});
  server = await startServer();
  superAdmin = await adminAs(server, 'super_admin', 81);
  admin = await adminAs(server, 'admin', 82);
  support = await adminAs(server, 'support_admin', 83);

  // Source shop: bought, sold on credit and for cash, collected a payment
  S = await createShop('Ramesh Naidu');
  await ShopSettings.create({ userId: S.userId, shopName: 'Sri Venkateswara Fertilizers' });
  const urea = await S.product('Urea 45kg');
  const dap = await S.product('DAP 50kg');
  await S.buy(urea, 20);
  await S.buy(dap, 10);
  const ravi = await S.customer('Ravi Kumar');
  const sita = await S.customer('Sita Devi');
  const credit = await S.sell(urea, 3, { customerId: String(ravi._id), customerName: ravi.name, customerMobile: ravi.mobile, customerType: 'ADDED', paidAmount: 100 });
  await S.sell(dap, 2);
  await customerService.recordPayment(String(ravi._id), { amount: 50, invoiceId: String(credit._id), paymentMode: 'Cash' }, S.userId);
  Object.assign(sourceIds, { urea: urea._id, dap: dap._id, ravi: ravi._id, sita: sita._id, creditInvoice: credit._id });
});
after(async () => { await server.close(); await closeTestDb(); });

test('one search box finds a shop by mobile, e-mail, shop name, owner name or shop ID', async () => {
  const find = async (q) => {
    const res = await admin('GET', `/admin/backups/shops?search=${encodeURIComponent(q)}`);
    assert.equal(res.status, 200, res.text);
    return res.data.items.map((s) => s.shopId);
  };
  const id = String(S.userId);
  assert.deepEqual(await find(S.user.mobile), [id]);
  assert.deepEqual(await find(`+91 ${S.user.mobile.slice(0, 5)} ${S.user.mobile.slice(5)}`), [id], 'spaces and +91 are ignored');
  assert.deepEqual(await find(S.user.email.toUpperCase()), [id]);
  assert.deepEqual(await find('venkateswara'), [id], 'partial shop name, any case');
  assert.deepEqual(await find('ramesh nai'), [id], 'partial owner name');
  assert.deepEqual(await find(id), [id]);
  const res = await admin('GET', `/admin/backups/shops?search=${S.user.mobile}`);
  const shop = res.data.items[0];
  assert.equal(shop.shopName, 'Sri Venkateswara Fertilizers');
  assert.equal(shop.ownerName, 'Ramesh Naidu');
  assert.equal(shop.email, S.user.email);
  assert.equal(shop.subscriptionStatus, 'NO_PLAN');
  assert.ok(!('passwordHash' in shop));
  assert.deepEqual(await find(admin.user.email), [], 'admins are not shops');
  assert.equal((await support('GET', '/admin/backups/shops?search=a')).status, 403);
});

test('the backup preview counts the real records, and the shop backup holds exactly those', async () => {
  const p = await admin('GET', `/admin/backups/shop/preview?shopId=${S.userId}`);
  assert.equal(p.status, 200, p.text);
  for (const c of collectionsFor(S.userId)) {
    const counted = p.data.collections.find((x) => x.collection === c.name);
    assert.equal(counted.found, await c.model.collection.countDocuments(c.filter), c.name);
    assert.equal(counted.eligible, counted.found);
  }
  const invoices = p.data.collections.find((x) => x.collection === 'salesInvoices');
  assert.equal(invoices.found, 2);
  assert.equal(invoices.label, 'Sales invoices');
  assert.equal(p.data.totalRecords, p.data.collections.reduce((n, c) => n + c.found, 0));
  assert.ok(p.data.notIncluded.some((c) => c.collection === 'coupons'));

  const made = await admin('POST', '/admin/backups/shop', { userId: String(S.userId) });
  assert.equal(made.status, 200, made.text);
  shopBackupId = made.data.backupId;
  const { MetadataModel } = getBackupModels(await getBackupDbConnection());
  const meta = await MetadataModel.findOne({ backupId: shopBackupId }).lean();
  assert.equal(meta.verification.status, 'PASSED');
  for (const s of meta.collectionStats) {
    assert.equal(s.recordCount, p.data.collections.find((c) => c.collection === s.collectionName).found, s.collectionName);
  }
});

test('restore into an empty shop adds everything with new IDs and intact links; the source is untouched', async () => {
  const E = await emptyShop('Empty Owner', 'Empty Shop');
  const sourceBefore = await records(S.userId);
  const { plan, result } = await restore(shopBackupId, { destinationShopId: String(E._id) });

  for (const name of BUSINESS) assert.equal(row(plan, name).toAdd, sourceBefore[name].length, name);
  assert.equal(plan.totals.existing, 0);
  assert.equal(plan.totals.conflicts + plan.totals.unresolved, 0);
  assert.ok(row(plan, 'shopSettings').skipped === 1, "the source's shop settings are not given to another shop");
  assert.equal(result.status, 'COMPLETED');
  assert.ok(result.safetyBackupId);

  const dest = await records(E._id);
  assert.deepEqual(countOf(dest), countOf(sourceBefore));
  const sourceIdSet = new Set(Object.values(sourceBefore).flat().map((d) => String(d._id)));
  assert.ok(Object.values(dest).flat().every((d) => !sourceIdSet.has(String(d._id))), 'all IDs are new');
  assert.deepEqual(await foreignReferences(E._id), []);
  assert.deepEqual(await records(S.userId), sourceBefore, 'source unchanged');

  // Invoice, stock and ledger links all point inside the destination, and stock matches the source
  const ids = (name) => new Set(dest[name].map((d) => String(d._id)));
  for (const inv of dest.salesInvoices) {
    for (const item of inv.items) {
      assert.ok(ids('products').has(String(item.productId)));
      if (item.batchId) assert.ok(ids('productBatches').has(String(item.batchId)));
    }
  }
  const refs = new Set([...ids('purchases'), ...ids('salesInvoices'), ...ids('salesReturns'), ...ids('purchaseReturns')]);
  for (const l of dest.stockLedgers) if (l.referenceId) assert.ok(refs.has(String(l.referenceId)), `stock ledger ${l.transactionType}`);
  for (const p of dest.customerPayments) assert.ok(ids('customers').has(String(p.customer)));
  const stockBy = (snap) => snap.productBatches.map((b) => `${b.productName}:${b.currentStock}`).sort();
  assert.deepEqual(stockBy(dest), stockBy(sourceBefore));
  const ravi = dest.customers.find((c) => c.name === 'Ravi Kumar');
  assert.equal(ravi.outstandingBalance, sourceBefore.customers.find((c) => c.name === 'Ravi Kumar').outstandingBalance);

  const again = await preview(shopBackupId, { destinationShopId: String(E._id) });
  assert.equal(again.data.totals.toAdd, 0, 'a second restore finds nothing missing');
  const history = await getRestoreHistoryModel(await getBackupDbConnection()).findOne({ restoreId: result.restoreId }).lean();
  assert.equal(history.mode, 'SHOP_MERGE');
  assert.equal(history.summary.totalRestored, plan.totals.toAdd);
  assert.ok(await AdminAuditLog.findOne({ action: 'SHOP_RESTORE_COMPLETED', targetId: result.restoreId }).lean());
});

test("restore into the backup's own shop adds back only the lost records and changes nothing else", async () => {
  const original = await records(S.userId);
  // Lost directly in the database: one credit bill with its stock movements and payments, and one customer
  const lostInvoice = sourceIds.creditInvoice;
  const lostRows = {
    salesInvoices: await SalesInvoice.collection.find({ _id: lostInvoice }).toArray(),
    stockLedgers: await StockLedger.collection.find({ referenceId: lostInvoice }).toArray(),
    customerPayments: await CustomerPayment.collection.find({ invoiceId: lostInvoice }).toArray(),
    customers: await Customer.collection.find({ _id: sourceIds.sita }).toArray(),
  };
  const lostCount = Object.values(lostRows).reduce((n, r) => n + r.length, 0);
  assert.ok(lostRows.stockLedgers.length >= 1 && lostRows.customerPayments.length >= 1);
  await SalesInvoice.collection.deleteOne({ _id: lostInvoice });
  await StockLedger.collection.deleteMany({ referenceId: lostInvoice });
  await CustomerPayment.collection.deleteMany({ invoiceId: lostInvoice });
  await Customer.collection.deleteOne({ _id: sourceIds.sita });
  const kept = await records(S.userId);
  const batchStock = (await ProductBatch.collection.find({ userId: S.userId }).toArray()).map((b) => b.currentStock);

  const { plan, result } = await restore(shopBackupId, { destinationShopId: String(S.userId) });
  assert.equal(plan.sameShop, true);
  assert.equal(plan.totals.toAdd, lostCount, 'exactly the lost records');
  assert.equal(plan.totals.conflicts + plan.totals.unresolved, 0);
  assert.deepEqual(plan.adjustments.batchStock, [], 'the lost sale was still counted in the batch, so stock is not changed again');
  assert.equal(result.status, 'COMPLETED');

  const now = await records(S.userId);
  assert.deepEqual(countOf(now), countOf(original));
  for (const [name, docs] of Object.entries(lostRows)) {
    for (const doc of docs) {
      const back = now[name].find((d) => String(d._id) === String(doc._id));
      assert.ok(back, `${name} ${doc._id} restored with its own ID`);
      assert.deepEqual(withoutDerived(back), withoutDerived(doc));
    }
  }
  for (const [name, docs] of Object.entries(kept)) {
    for (const doc of docs) {
      const same = now[name].find((d) => String(d._id) === String(doc._id));
      assert.deepEqual(withoutDerived(same), withoutDerived(doc), `${name} ${doc._id} not overwritten`);
    }
  }
  assert.deepEqual((await ProductBatch.collection.find({ userId: S.userId }).toArray()).map((b) => b.currentStock), batchStock);
  const ravi = await Customer.collection.findOne({ _id: sourceIds.ravi });
  assert.equal(ravi.outstandingBalance, original.customers.find((c) => String(c._id) === String(sourceIds.ravi)).outstandingBalance, 'balance recalculated from the restored bill and payment');
});

test('a shop that already has some of the records: links them, skips conflicts and what depends on them', async () => {
  const D = await createShop('Dest Owner');
  const ravi = original('customers', sourceIds.ravi);
  const sita = original('customers', sourceIds.sita);
  // Same customer (same mobile and name), a different person on Sita's mobile, and the same product
  await Customer.create({ userId: D.userId, name: (await ravi).name, mobile: (await ravi).mobile, customerType: 'ADDED' });
  await Customer.create({ userId: D.userId, name: 'Someone Else', mobile: (await sita).mobile, customerType: 'ADDED' });
  const dUrea = await D.product('Urea 45kg');
  await D.buy(dUrea, 5);
  // A different bill that already uses the credit bill's number
  const own = await D.sell(dUrea, 1);
  const creditNumber = (await SalesInvoice.collection.findOne({ _id: sourceIds.creditInvoice })).invoiceNumber;
  await SalesInvoice.collection.updateOne({ _id: own._id }, { $set: { invoiceNumber: creditNumber } });
  const before = await records(D.userId);

  const p = await preview(shopBackupId, { destinationShopId: String(D.userId) });
  assert.equal(p.status, 200, p.text);
  const plan = p.data;
  assert.equal(row(plan, 'customers').existing, 1, 'Ravi is linked');
  assert.equal(row(plan, 'customers').conflicts, 1, "Sita's mobile belongs to someone else");
  assert.ok(plan.conflicts.items.some((c) => c.collection === 'customers' && /belongs to "Someone Else"/.test(c.reason)));
  assert.equal(row(plan, 'products').existing, 1, 'Urea is linked by name, brand and unit');
  assert.equal(row(plan, 'products').toAdd, 1, 'DAP is added');
  assert.equal(row(plan, 'brands').existing, 1);
  assert.equal(row(plan, 'salesInvoices').conflicts, 1, 'the credit bill number is taken by a different bill');
  assert.ok(row(plan, 'customerPayments').unresolved >= 1, "the credit bill's payments cannot be added without it");
  assert.ok(plan.unresolved.items.some((u) => /is a conflict/.test(u.reason)));
  assert.ok(row(plan, 'stockLedgers').unresolved >= 1);

  const res = await superAdmin('POST', `/admin/backups/${shopBackupId}/shop-restore/execute`, { destinationShopId: String(D.userId), confirmationText: 'RESTORE', planHash: plan.planHash });
  assert.equal(res.status, 200, res.text);
  const after = await records(D.userId);
  for (const name of BUSINESS) assert.equal(after[name].length, before[name].length + row(plan, name).toAdd, name);
  for (const [name, docs] of Object.entries(before)) {
    for (const doc of docs) {
      const same = after[name].find((d) => String(d._id) === String(doc._id));
      assert.deepEqual(withoutDerived(same), withoutDerived(doc), `${name} ${doc._id} not overwritten`);
    }
  }
  const mobiles = after.customers.filter((c) => c.customerType === 'ADDED').map((c) => c.mobile);
  assert.equal(new Set(mobiles).size, mobiles.length, 'no duplicate customers');
  const names = after.products.map((x) => x.name);
  assert.equal(new Set(names).size, names.length, 'no duplicate products');
  assert.deepEqual(await foreignReferences(D.userId), []);
  // Urea's stock total follows its batches (its own and the added one)
  const ureaBatches = after.productBatches.filter((b) => String(b.productId) === String(dUrea._id));
  const urea = await Product.collection.findOne({ _id: dUrea._id });
  assert.equal(urea.totalStock, ureaBatches.reduce((s, b) => s + b.currentStock, 0));
});

async function original(name, id) {
  return SHOP_MODELS[name].collection.findOne({ _id: id });
}

test("another shop's data is never restored or linked; stale, unconfirmed or unauthorised restores are refused", async () => {
  const T = await createShop('Third Shop');
  const tCustomer = await T.customer('Third Customer');
  // Bad data in the source: a payment that points at another shop's customer
  await CustomerPayment.create({ userId: S.userId, customer: tCustomer._id, customerName: 'x', amount: 10, refNo: 'BAD-REF-1', paymentType: 'GENERAL_PAYMENT' });
  const made = await admin('POST', '/admin/backups/shop', { userId: String(S.userId) });
  const backupId = made.data.backupId;
  const F = await emptyShop('Fresh Owner', 'Fresh Shop');
  const thirdBefore = await records(T.userId);

  const p = await preview(backupId, { destinationShopId: String(F._id) });
  assert.equal(p.status, 200, p.text);
  const bad = p.data.unresolved.items.find((u) => u.collection === 'customerPayments');
  assert.match(bad.reason, /another shop's data/);

  assert.equal((await preview(backupId, { destinationShopId: String(F._id) }, admin)).status, 403, 'admins without super admin rights cannot restore');
  assert.equal((await preview(backupId, { destinationShopId: String(F._id), sourceShopId: String(T.userId) })).status, 400, 'a shop backup restores only its own shop');
  const wrongWord = await superAdmin('POST', `/admin/backups/${backupId}/shop-restore/execute`, { destinationShopId: String(F._id), confirmationText: 'yes', planHash: p.data.planHash });
  assert.equal(wrongWord.status, 400);
  await Customer.create({ userId: F._id, name: 'Walk In Changed', mobile: '9000011111', customerType: 'ADDED' });
  const stale = await superAdmin('POST', `/admin/backups/${backupId}/shop-restore/execute`, { destinationShopId: String(F._id), confirmationText: 'RESTORE', planHash: 'not-the-plan' });
  assert.equal(stale.status, 409, 'refused when the plan is not the one previewed');

  const { result } = await restore(backupId, { destinationShopId: String(F._id) });
  assert.equal(result.status, 'COMPLETED');
  assert.deepEqual(await foreignReferences(F._id), []);
  assert.equal(await CustomerPayment.countDocuments({ userId: F._id, refNo: 'BAD-REF-1' }), 0);
  assert.deepEqual(await records(T.userId), thirdBefore, 'the third shop is untouched');
});

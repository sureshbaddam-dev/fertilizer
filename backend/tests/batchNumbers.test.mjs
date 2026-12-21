// Regression tests: every purchase line is its own batch with its own number; one product never has two
// active batches with the same number; stock, expiry, write-offs and sales act on the right batch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { productService, normalizeBatchNumber } = await import('../src/modules/products/services/product.service.js');
const model = (name) => mongoose.model(name);
before(() => connectTestDb());
after(closeTestDb);

const setup = async (name) => {
  const shop = await createShop(name);
  const urea = await shop.product('Urea');
  const dap = await shop.product('DAP');
  const buy = (lines) => purchaseService.createPurchase({
    supplierId: shop.supplier._id,
    items: lines.map((l) => ({ purchaseRate: 50, sellingPrice: 100, quantity: 10, ...l })),
  }, shop.userId);
  const batches = async (productId) => model('ProductBatch')
    .find({ userId: shop.userId, ...(productId ? { productId } : {}), isDeleted: { $ne: true } }).sort({ _id: 1 }).lean();
  const stock = async (product) => (await model('Product').findById(product._id)).totalStock;
  return { shop, urea, dap, buy, batches, stock };
};
const numbers = (list) => list.map((b) => b.batchNumber);
const day = (iso) => new Date(iso).toISOString().slice(0, 10);

test('batch numbers as typed are kept; placeholders mean "no number"', () => {
  assert.equal(normalizeBatchNumber('  LOT  77 A '), 'LOT 77 A');
  assert.equal(normalizeBatchNumber('lot-7'), 'lot-7', 'letter case is kept');
  assert.equal(normalizeBatchNumber('AUTO-123'), '');
  assert.equal(normalizeBatchNumber('BATCH-1'), '');
  assert.equal(normalizeBatchNumber(undefined), '');
});

test('two different products in one purchase get their own batches and numbers', async () => {
  const { urea, dap, buy, batches, stock } = await setup('BatchTwoProducts');
  await buy([{ productId: urea._id }, { productId: dap._id, quantity: 4 }]);
  const all = await batches();
  assert.equal(all.length, 2);
  assert.equal(new Set(numbers(all)).size, 2, 'different numbers');
  assert.deepEqual(all.map((b) => [String(b.productId), b.currentStock]), [[String(urea._id), 10], [String(dap._id), 4]]);
  assert.deepEqual([await stock(urea), await stock(dap)], [10, 4]);
});

test('same product with two supplier batches: numbers, expiry dates and quantities stay separate', async () => {
  const { urea, buy, batches, stock } = await setup('BatchTwoLots');
  await buy([
    { productId: urea._id, batchNumber: 'LOT-A1', quantity: 6, expiryDate: '2027-03-31', mfgDate: '2026-03-01' },
    { productId: urea._id, batchNumber: 'LOT-B2', quantity: 9, expiryDate: '2027-09-30' },
  ]);
  const list = await batches(urea._id);
  assert.deepEqual(list.map((b) => [b.batchNumber, b.currentStock, day(b.expiryDate)]), [['LOT-A1', 6, '2027-03-31'], ['LOT-B2', 9, '2027-09-30']]);
  assert.equal(day(list[0].mfgDate), '2026-03-01');
  const lines = await model('PurchaseItem').find({ purchaseId: list[0].purchaseId }).sort({ _id: 1 }).lean();
  assert.deepEqual(lines.map((l) => [l.batchNumber, String(l.batchId), day(l.expiryDate)]),
    [['LOT-A1', String(list[0]._id), '2027-03-31'], ['LOT-B2', String(list[1]._id), '2027-09-30']]);
  assert.equal(await stock(urea), 15);
});

test('same product on two lines without batch numbers, and in two separate purchases: all numbers differ', async () => {
  const { urea, buy, batches } = await setup('BatchNoNumbers');
  await buy([{ productId: urea._id }, { productId: urea._id }]);
  await buy([{ productId: urea._id }]);
  const list = await batches(urea._id);
  assert.equal(list.length, 3);
  assert.equal(new Set(numbers(list)).size, 3);
  for (const n of numbers(list)) assert.match(n, /^[A-Z]B\d{4}\d+$/, 'the shop series, e.g. AB26121');
});

test('a batch number this product already has is refused; nothing is saved', async () => {
  const { shop, urea, dap, buy, batches, stock } = await setup('BatchExisting');
  await buy([{ productId: urea._id }]);
  const [first] = await batches(urea._id);
  // The purchase screen used to pre-fill an existing batch's number: that made a second batch with the same number
  await assert.rejects(buy([{ productId: urea._id, batchNumber: first.batchNumber }]), (e) => e.statusCode === 409 && /already has a batch/.test(e.message));
  await assert.rejects(buy([{ productId: urea._id, batchNumber: first.batchNumber.toLowerCase() }]), /already has a batch/, 'letter case does not matter');
  assert.equal((await batches(urea._id)).length, 1);
  assert.equal(await stock(urea), 10, 'stock unchanged');
  assert.equal(await model('Purchase').countDocuments({ userId: shop.userId }), 1);
  // Another product may have the same manufacturer lot number
  await buy([{ productId: dap._id, batchNumber: first.batchNumber }]);
  assert.deepEqual(numbers(await batches(dap._id)), [first.batchNumber]);
});

test('the same batch number twice for one product in one bill is refused', async () => {
  const { shop, urea, buy } = await setup('BatchTwiceInBill');
  await assert.rejects(buy([{ productId: urea._id, batchNumber: 'LOT-7' }, { productId: urea._id, batchNumber: 'lot-7 ' }]),
    (e) => e.statusCode === 400 && /entered on two lines/.test(e.message));
  assert.equal(await model('ProductBatch').countDocuments({ userId: shop.userId }), 0);
});

test('invalid batch details are refused', async () => {
  const { urea, buy } = await setup('BatchInvalid');
  await assert.rejects(buy([{ productId: urea._id, expiryDate: 'not-a-date' }]), /Expiry date .* not a valid date/);
  await assert.rejects(buy([{ productId: urea._id, mfgDate: '2027-01-01', expiryDate: '2026-01-01' }]), /before its manufacturing date/);
  await assert.rejects(buy([{ productId: urea._id, batchNumber: 'X'.repeat(51) }]), /too long/);
});

test('purchases saved at the same moment get different batch numbers', async () => {
  const { urea, dap, buy, batches } = await setup('BatchConcurrent');
  await Promise.all(Array.from({ length: 6 }, (_, i) => buy([{ productId: i % 2 ? urea._id : dap._id }, { productId: urea._id }])));
  const all = await batches();
  assert.equal(all.length, 12);
  assert.equal(new Set(numbers(all)).size, 12, 'no two batches share a number');
});

test('restoring a deleted purchase is refused when its batch number was reused meanwhile', async () => {
  const { shop, urea, buy, batches, stock } = await setup('BatchRestore');
  const { purchase } = await buy([{ productId: urea._id, batchNumber: 'LOT-R' }]);
  await purchaseService.softDeletePurchase(String(purchase._id), shop.userId, 'DELETE');
  await buy([{ productId: urea._id, batchNumber: 'LOT-R', quantity: 3 }]); // allowed: the first one is deleted
  await assert.rejects(purchaseService.restorePurchase(String(purchase._id), shop.userId), (e) => e.statusCode === 409 && /another batch numbered/.test(e.message));
  assert.equal((await model('Purchase').findById(purchase._id)).isDeleted, true);
  assert.deepEqual((await batches(urea._id)).map((b) => [b.batchNumber, b.currentStock]), [['LOT-R', 3]]);
  assert.equal(await stock(urea), 3);
});

test('opening stock refuses a batch number the product already has, in any letter case', async () => {
  const { shop, urea, buy } = await setup('BatchOpening');
  await buy([{ productId: urea._id, batchNumber: 'LOT-O' }]);
  await assert.rejects(productService.addOpeningStock({ productId: String(urea._id), quantity: 5, purchaseRate: 40, batchNumber: 'lot-o' }, shop.userId), /already exists/);
});

test('a write-off and a sale take stock from the right batch', async () => {
  const { shop, urea, buy, batches, stock } = await setup('BatchUse');
  await buy([{ productId: urea._id, batchNumber: 'OLD-1', quantity: 5 }]);
  await buy([{ productId: urea._id, batchNumber: 'NEW-2', quantity: 8 }]);
  const [older, newer] = await batches(urea._id);

  // Write-off against the chosen (newer) batch
  await productService.recordDamagedStock({ productId: String(urea._id), quantity: 2, batchId: String(newer._id), reason: 'Torn' }, shop.userId);
  let list = await batches(urea._id);
  assert.deepEqual(list.map((b) => [b.batchNumber, b.currentStock]), [['OLD-1', 5], ['NEW-2', 6]]);

  // A sale takes the older batch first and records which batch it used
  const bill = await shop.sell(urea, 7);
  const allocations = bill.items[0].batchAllocations.map((a) => [a.batchNumber, a.quantity, String(a.batchId)]);
  assert.deepEqual(allocations, [['OLD-1', 5, String(older._id)], ['NEW-2', 2, String(newer._id)]]);
  list = await batches(urea._id);
  assert.deepEqual(list.map((b) => [b.batchNumber, b.currentStock]), [['OLD-1', 0], ['NEW-2', 4]]);
  assert.equal(await stock(urea), 4, 'product total = sum of its batches');
});

test('each shop has its own batches: another shop may use the same numbers', async () => {
  const a = await setup('BatchTenantA');
  const b = await setup('BatchTenantB');
  await a.buy([{ productId: a.urea._id, batchNumber: 'SHARED-1' }]);
  await b.buy([{ productId: b.urea._id, batchNumber: 'SHARED-1' }]);
  await a.buy([{ productId: a.urea._id }]);
  await b.buy([{ productId: b.urea._id }]);
  assert.equal((await a.batches()).length, 2);
  assert.equal((await b.batches()).length, 2);
  assert.ok((await a.batches()).every((x) => String(x.userId) === String(a.shop.userId)));
});

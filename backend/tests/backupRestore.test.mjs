import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { backupService, serializeSnapshotToChunks, reassembleChunksToSnapshot, loadBackupSnapshotData } = await import('../src/modules/admin/services/backup.service.js');
const { restoreService } = await import('../src/modules/admin/services/restore.service.js');
const { getBackupDbConnection } = await import('../src/config/backupDb.config.js');
const { getBackupModels } = await import('../src/modules/admin/models/backupAtlas.model.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { productService } = await import('../src/modules/products/services/product.service.js');
const { User } = await import('../src/modules/auth/user.model.js');

const { EJSON } = mongoose.mongo.BSON;
const model = (name) => mongoose.model(name);
const backup = async () => (await backupService.createDatabaseBackup({ adminUser: null })).backupId;
const restore = (backupId, extra = {}) => restoreService.executeRestore({ backupId, confirmationText: 'RESTORE', ...extra });
const wipe = async () => {
  for (const c of await mongoose.connection.db.collections()) await c.deleteMany({});
};
const SECRET_FIELDS = ['passwordHash', 'currentRefreshToken', 'emailVerificationToken', 'emailVerificationExpires', 'adminRefreshJtiHash'];
/** Every document of every collection, as typed text, so IDs, dates and numbers are compared exactly. */
const dump = async (ignore = []) => {
  const out = {};
  for (const c of await mongoose.connection.db.collections()) {
    if (ignore.includes(c.collectionName)) continue;
    const docs = await c.find().sort({ _id: 1 }).toArray();
    if (docs.length) {
      out[c.collectionName] = docs.map((d) => EJSON.stringify(Object.fromEntries(Object.entries(d).filter(([key]) => !SECRET_FIELDS.includes(key))), { relaxed: false }));
    }
  }
  return out;
};
/**
 * Rewrites a new backup into a format of older backups (formatVersion 1), so those keep being tested:
 * 'inline' (one snapshot document), 'chunked' (typed text chunks) or 'chunked-plain' (plain JSON chunks).
 */
const makeLegacy = async (backupId, mode) => {
  const conn = await getBackupDbConnection();
  const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(conn);
  const snapshotData = await loadBackupSnapshotData(conn, backupId);
  await ChunkModel.deleteMany({ backupId });
  let chunks = [];
  if (mode === 'inline') {
    await SnapshotModel.updateOne({ backupId }, { snapshotData });
  } else {
    chunks = serializeSnapshotToChunks(snapshotData, 4000).map((c) => (
      mode === 'chunked-plain' ? { ...c, payloadJson: JSON.stringify(EJSON.parse(c.payloadJson)) } : c
    ));
    await ChunkModel.insertMany(chunks.map((c) => ({ ...c, backupId })));
    await SnapshotModel.updateOne({ backupId }, { snapshotData: { __chunked: true, totalChunks: chunks.length } });
  }
  await MetadataModel.updateOne({ backupId }, { formatVersion: 1, isChunked: mode !== 'inline', chunkCount: chunks.length, checksum: '' });
  return { snapshotData, chunks };
};
const stockOf = async (product) => {
  const batches = await model('ProductBatch').find({ productId: product._id, isDeleted: { $ne: true } }).lean();
  return [(await model('Product').findById(product._id).lean()).totalStock, batches.reduce((s, b) => s + b.currentStock, 0)];
};

/** A shop with purchases, cash and credit bills, a payment, a cancelled bill and a sold-out product. */
const busyShop = async (name) => {
  const shop = await createShop(name);
  const [urea, dap] = [await shop.product('Urea'), await shop.product('DAP')];
  const purchase = await shop.buy(urea, 100, { purchase: { paidAmount: 1000 } });
  await shop.buy(dap, 100);
  const farmer = await shop.customer('Farmer');
  await shop.sell(urea, 10);
  const credit = await shop.sell(urea, 5, { customerId: String(farmer._id), customerName: 'Farmer', customerMobile: farmer.mobile, paidAmount: 100 });
  await customerService.recordPayment(farmer._id, { amount: 150, invoiceId: String(credit._id) }, shop.userId);
  const cancelled = await shop.sell(urea, 3);
  await salesInvoiceService.cancelInvoice(String(cancelled._id), shop.userId, 'test');
  await shop.sell(dap, 80);
  await shop.sell(dap, 20);
  return { ...shop, urea, dap, farmer, credit, cancelled, purchase };
};

before(() => connectTestDb());
after(async () => {
  const conn = await getBackupDbConnection();
  if (conn.name.startsWith('vedixa_test_')) await conn.dropDatabase();
  await conn.close();
  await closeTestDb();
});

test('backup, total loss, restore: every record of two shops comes back identical', async () => {
  const [a, b] = [await busyShop('A'), await busyShop('B')];
  const expected = await dump();
  const id = await backup();
  await wipe();
  const result = await restore(id);
  assert.equal(result.status, 'COMPLETED', result.errorMessage);
  assert.deepEqual(await dump(), expected);
  for (const s of [a, b]) {
    assert.deepEqual(await stockOf(s.urea), [85, 85]);
    assert.deepEqual(await stockOf(s.dap), [0, 0]);
  }

  // Repeating the same restore changes nothing
  const again = await restore(id);
  assert.equal(again.summary.totalRestored, 0);
  assert.deepEqual(await dump(), expected);

  // The shop can continue billing with the next free number
  const next = await a.sell(a.urea, 1);
  assert.equal(await model('SalesInvoice').countDocuments({ userId: a.userId, invoiceNumber: next.invoiceNumber }), 1);
  assert.deepEqual(await stockOf(a.urea), [84, 84]);
});

test('restoring one shop leaves every other shop untouched', async () => {
  const [a, b] = [await busyShop('C'), await busyShop('D')];
  const expected = await dump();
  const id = await backup();
  for (const c of await mongoose.connection.db.collections()) {
    await c.deleteMany({ $or: [{ userId: { $in: [a.userId, b.userId] } }, { _id: { $in: [a.userId, b.userId] } }] });
  }
  await restore(id, { targetUserId: String(a.userId) });
  assert.equal(await model('SalesInvoice').countDocuments({ userId: b.userId }), 0);
  await restore(id, { targetUserId: String(b.userId) });
  assert.deepEqual(await dump(), expected);
});

test('lost invoices come back without a second stock deduction; newer live data is kept', async () => {
  const s = await busyShop('E');
  const id = await backup();
  await s.sell(s.urea, 7); // after the backup
  await model('SalesInvoice').collection.deleteMany({ _id: s.credit._id });
  await model('InvoiceCounter').collection.updateMany({ userId: s.userId }, { $set: { seq: 0 } });
  const result = await restore(id, { targetUserId: String(s.userId), selectedCollections: ['salesInvoices'] });
  assert.equal(result.summary.totalRestored, 1);
  assert.deepEqual(await stockOf(s.urea), [78, 78]);
  assert.equal((await model('SalesInvoice').findById(s.credit._id)).dueAmount, 250);
  assert.equal((await model('Customer').findById(s.farmer._id)).outstandingBalance, 250);
  assert.ok((await model('InvoiceCounter').findOne({ userId: s.userId, prefix: { $ne: 'PUR' } })).seq >= 5);
});

test('sold-out batches, cancelled bills and deleted purchases after the backup are not undone', async () => {
  const s = await createShop('F');
  const [p, q] = [await s.product('P'), await s.product('Q')];
  await s.buy(p, 20);
  const purchase = await s.buy(q, 30);
  const bill = await s.sell(p, 5);
  const id = await backup();
  await s.sell(p, 15);
  await salesInvoiceService.cancelInvoice(String(bill._id), s.userId, 'x');
  await s.sell(p, 5);
  const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
  await purchaseService.softDeletePurchase(String((purchase.purchase || purchase)._id), s.userId, 'DELETE');
  const expected = await dump();
  const result = await restore(id, { targetUserId: String(s.userId) });
  assert.equal(result.summary.totalRestored, 0);
  assert.deepEqual(await dump(), expected);
  assert.deepEqual(await stockOf(p), [0, 0]);
});

test('a deactivated product is switched back on with its current stock and prices', async () => {
  const s = await busyShop('G');
  const id = await backup();
  await s.sell(s.urea, 10);
  await productService.deactivateProduct(String(s.urea._id), s.userId);
  await User.updateOne({ _id: s.userId }, { isActive: false });
  await restore(id, { targetUserId: String(s.userId) });
  const product = await model('Product').findById(s.urea._id);
  assert.deepEqual([product.isActive, product.deletedAt, product.totalStock], [true, null, 75]);
  assert.equal((await User.findById(s.userId)).isActive, false, 'a blocked account must stay blocked');
});

test('a deleted customer payment comes back and bill and balance follow', async () => {
  const s = await busyShop('H');
  const id = await backup();
  const payment = await model('CustomerPayment').findOne({ userId: s.userId, amount: 150 });
  await customerService.deletePayment(String(payment._id), s.userId);
  assert.equal((await model('Customer').findById(s.farmer._id)).outstandingBalance, 400);
  await restore(id, { targetUserId: String(s.userId) });
  assert.equal((await model('Customer').findById(s.farmer._id)).outstandingBalance, 250);
  const bill = await model('SalesInvoice').findById(s.credit._id);
  assert.deepEqual([bill.paidAmount, bill.dueAmount, bill.status], [250, 250, 'Partial']);
});

test('a failure part-way rolls the shop back completely', async () => {
  for (const withTransactions of [true, false]) {
    const s = await busyShop(`I${withTransactions}`);
    const id = await backup();
    for (const c of await mongoose.connection.db.collections()) await c.deleteMany({ userId: s.userId });
    // Meanwhile another bill took one of the old numbers
    await model('SalesInvoice').collection.insertOne({ userId: s.userId, invoiceNumber: s.credit.invoiceNumber, totalAmount: 1 });
    const expected = await dump();
    const { startSession } = mongoose;
    if (!withTransactions) {
      mongoose.startSession = async (o) => {
        if (o?.snapshot) return startSession.call(mongoose, o);
        throw new Error('no sessions');
      };
    }
    try {
      await assert.rejects(restore(id, { targetUserId: String(s.userId) }), /already uses the same invoiceNumber/);
    } finally {
      mongoose.startSession = startSession;
    }
    assert.deepEqual(await dump(), expected, `transactions: ${withTransactions}`);
    await model('SalesInvoice').collection.deleteOne({ userId: s.userId, totalAmount: 1 });
    assert.equal((await restore(id, { targetUserId: String(s.userId) })).status, 'COMPLETED');
  }
});

test('one shop with a conflict does not stop the others, and the result says so', async () => {
  await wipe();
  const [a, b] = [await busyShop('J'), await busyShop('K')];
  const id = await backup();
  await wipe();
  await User.create({ ownerName: 'New', mobile: a.user.mobile });
  const result = await restore(id);
  assert.equal(result.status, 'PARTIAL');
  assert.match(result.errorMessage, new RegExp(`Shop ${a.userId} was not changed.*mobile`));
  assert.equal(await model('SalesInvoice').countDocuments({ userId: a.userId }), 0);
  assert.equal(await model('SalesInvoice').countDocuments({ userId: b.userId }), 5);
});

test('unsafe requests are refused before anything is written', async () => {
  await wipe();
  const s = await busyShop('L');
  const id = await backup();
  const target = { targetUserId: String(s.userId) };
  for (const c of await mongoose.connection.db.collections()) await c.deleteMany({ userId: s.userId });
  const expected = await dump();
  await assert.rejects(restore(id, { ...target, selectedCollections: ['salesInvoices'] }), /Cannot restore salesInvoices without/);
  await assert.rejects(restore(id, { targetUserId: '' }), /valid user/);
  await assert.rejects(restore(id, { targetUserId: null }), /valid user/);
  await assert.rejects(restore(id, { selectedCollections: ['constructor'] }), /Unknown collection/);
  await assert.rejects(restore(id, { confirmationText: 'restore' }), /must type RESTORE/);

  const { MetadataModel, SnapshotModel } = getBackupModels(await getBackupDbConnection());
  await makeLegacy(id, 'inline');
  await SnapshotModel.collection.updateOne({ backupId: id }, { $pop: { 'snapshotData.salesInvoices': 1 } });
  await assert.rejects(restore(id, target), /incomplete: salesInvoices/);
  await MetadataModel.updateOne({ backupId: id }, { status: 'FAILED' });
  await assert.rejects(restore(id, target), /did not complete/);
  assert.deepEqual(await dump(), expected);
});

test('chunked backups restore identically, in the current format and in those made before it', async () => {
  await wipe();
  const s = await busyShop('M');
  const expected = await dump();
  const { MetadataModel, ChunkModel } = getBackupModels(await getBackupDbConnection());
  for (const mode of ['current', 'chunked', 'chunked-plain']) {
    const id = await backup();
    if (mode !== 'current') {
      const { snapshotData, chunks } = await makeLegacy(id, mode);
      assert.ok(chunks.length > 3);
      if (mode === 'chunked') assert.deepEqual(EJSON.stringify(reassembleChunksToSnapshot(chunks)), EJSON.stringify(snapshotData));
    }
    await wipe();
    await restore(id);
    assert.deepEqual(await dump(), expected, `format: ${mode}`);
    assert.equal(await model('Product').countDocuments({ userId: s.userId }), 2);

    await ChunkModel.deleteOne({ backupId: id, chunkIndex: 1 });
    await assert.rejects(restore(id), /missing or corrupted/);
    await MetadataModel.deleteOne({ backupId: id });
  }
});

test('a bill saved while the backup runs is fully in it or not at all', async () => {
  await wipe();
  const s = await createShop('N');
  const p = await s.product('P');
  await s.buy(p, 1000);
  let isRunning = true;
  const billing = (async () => { while (isRunning) await s.sell(p, 1); })();
  const ids = [];
  for (let i = 0; i < 5; i += 1) ids.push(await backup());
  isRunning = false;
  await billing;
  const conn = await getBackupDbConnection();
  for (const backupId of ids) {
    const d = await loadBackupSnapshotData(conn, backupId);
    const sold = (d.salesInvoices || []).length;
    assert.equal(d.products[0].totalStock, 1000 - sold);
    assert.equal(d.productBatches[0].currentStock, 1000 - sold);
  }
});

test('internal backups keep password hashes (so restored shops can sign in); downloads never hold them or session tokens', async () => {
  await wipe();
  await User.create({ ownerName: 'X', mobile: '9999999999', passwordHash: 'hash-value', currentRefreshToken: 'token-value' });
  const id = await backup();
  const internal = await loadBackupSnapshotData(await getBackupDbConnection(), id);
  assert.equal(internal.users[0].passwordHash, 'hash-value');
  assert.doesNotMatch(JSON.stringify(internal), /token-value/);
  const payload = await backupService.downloadBackupPayload(id);
  assert.equal(payload.snapshotData.users.length, 1);
  assert.doesNotMatch(JSON.stringify(payload), /hash-value|token-value/);
});

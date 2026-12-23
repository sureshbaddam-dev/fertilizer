/**
 * Mongoose 9 upgrade checks:
 *  - the product pre-validate hook (no next() callback any more)
 *  - restore casting of arrays (SchemaType `caster` was removed; `embeddedSchemaType` replaces it)
 *  - a full backup → restore into a separate, empty database, compared value by value and type by type
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { backupService, serializeSnapshotToChunks, loadBackupSnapshotData } = await import('../src/modules/admin/services/backup.service.js');
const { restoreService, restoreTypes, arrayElementType } = await import('../src/modules/admin/services/restore.service.js');
const { getBackupDbConnection } = await import('../src/config/backupDb.config.js');
const { getBackupModels } = await import('../src/modules/admin/models/backupAtlas.model.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { salesReturnService } = await import('../src/modules/sales/services/salesReturn.service.js');
const { purchaseReturnService } = await import('../src/modules/purchases/services/purchaseReturn.service.js');
const { supplierService } = await import('../src/modules/suppliers/services/supplier.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { productService } = await import('../src/modules/products/services/product.service.js');
const { shopDiscountService } = await import('../src/modules/settings/services/shopDiscount.service.js');
const { Product } = await import('../src/modules/products/models/product.model.js');
const { Category } = await import('../src/modules/masters/models/category.model.js');
const { brandService } = await import('../src/modules/masters/services/brand.service.js');
const { categoryService } = await import('../src/modules/masters/services/category.service.js');
const { unitService } = await import('../src/modules/masters/services/unit.service.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { productRepository } = await import('../src/modules/products/repositories/product.repository.js');

const { EJSON, ObjectId } = mongoose.mongo.BSON;
const model = (name) => mongoose.model(name);

const SOURCE_URI = process.env.MAIN_MONGODB_URI;
const SOURCE_DB = new URL(SOURCE_URI).pathname.slice(1);
const uriFor = (name) => SOURCE_URI.replace(`/${SOURCE_DB}?`, `/${name}?`);

/** Points the app's models at another throwaway database; `fresh` empties it and creates the app's indexes. */
const useDatabase = async (name, { fresh = false } = {}) => {
  assert.match(name, /^vedixa_test_/);
  await mongoose.disconnect();
  await mongoose.connect(uriFor(name), { autoIndex: true, serverSelectionTimeoutMS: 5000 });
  assert.equal(mongoose.connection.name, name);
  if (!fresh) return;
  await mongoose.connection.dropDatabase();
  for (const Model of Object.values(mongoose.models)) {
    await Model.createCollection().catch(() => {});
    await Model.syncIndexes();
  }
};

const SECRET_FIELDS = ['passwordHash', 'currentRefreshToken', 'emailVerificationToken', 'emailVerificationExpires', 'adminRefreshJtiHash'];
/** Every document of every collection as canonical EJSON: ObjectId, Date, Int32 and Double all compare exactly. */
const dump = async () => {
  const out = {};
  for (const c of await mongoose.connection.db.collections()) {
    const docs = await c.find().sort({ _id: 1 }).toArray();
    if (docs.length) {
      out[c.collectionName] = docs.map((d) => EJSON.stringify(
        Object.fromEntries(Object.entries(d).filter(([key]) => !SECRET_FIELDS.includes(key))),
        { relaxed: false }
      ));
    }
  }
  return out;
};

/** The expected dump with undeclared legacy product fields as text, as the plain-text backup format keeps them. */
const untypedLegacyFields = (expected) => ({
  ...expected,
  products: expected.products.map((json) => {
    const doc = EJSON.parse(json, { relaxed: false });
    for (const key of ['companyId', 'unitId']) if (doc[key] instanceof ObjectId) doc[key] = String(doc[key]);
    return EJSON.stringify(doc, { relaxed: false });
  }),
});

/** Number of documents per collection and shop. */
const countsByShop = async () => {
  const out = {};
  for (const c of await mongoose.connection.db.collections()) {
    const rows = await c.aggregate([{ $group: { _id: '$userId', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
    if (rows.length) out[c.collectionName] = rows.map((r) => `${r._id}:${r.n}`);
  }
  return out;
};

const indexesOf = async () => {
  const out = {};
  for (const c of await mongoose.connection.db.collections()) {
    out[c.collectionName] = (await c.indexes())
      .map(({ name, key, unique, sparse, partialFilterExpression, expireAfterSeconds }) => JSON.stringify({ name, key, unique, sparse, partialFilterExpression, expireAfterSeconds }))
      .sort();
  }
  return out;
};

/** [path, referenced model] for every reference in a schema, including arrays of IDs and nested sub-documents. */
const refPaths = (schema, prefix = []) => {
  const out = [];
  schema.eachPath((name, type) => {
    const path = [...prefix, ...name.split('.')];
    if (type.schema) return out.push(...refPaths(type.schema, path));
    const ref = type.options?.ref ?? (type.instance === 'Array' ? type.embeddedSchemaType?.options?.ref : undefined);
    if (typeof ref === 'string') out.push([path, ref]);
  });
  return out;
};
const readPath = (value, path) => {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap((v) => readPath(v, path));
  return path.length === 0 ? [value] : readPath(value[path[0]], path.slice(1));
};

/** Checks every reference in the database; IDs stored as text would not be found and would count as broken. */
const referenceReport = async () => {
  const broken = [];
  let checked = 0;
  const names = mongoose.modelNames();
  for (const name of names) {
    const Model = model(name);
    for (const [path, ref] of refPaths(Model.schema)) {
      if (!names.includes(ref)) continue;
      const docs = await Model.collection.find({}, { projection: { [path[0]]: 1 } }).toArray();
      const values = docs.flatMap((d) => readPath(d, path));
      if (!values.length) continue;
      checked += values.length;
      const notIds = values.filter((v) => !(v instanceof ObjectId));
      const ids = [...new Map(values.filter((v) => v instanceof ObjectId).map((v) => [String(v), v])).values()];
      const found = await model(ref).collection.countDocuments({ _id: { $in: ids } });
      if (notIds.length || found !== ids.length) {
        broken.push(`${name}.${path.join('.')}: ${notIds.length} not ObjectId, ${ids.length - found} missing`);
      }
    }
  }
  return { checked, broken: broken.sort() };
};

/** A shop with stock, batches with dates, returns, payments, notes, a write-off and a category discount. */
const fullShop = async (name) => {
  const shop = await createShop(name);
  const { userId } = shop;
  const seeds = await Category.create({ userId, name: 'Seeds', slug: 'seeds' });
  const urea = await shop.product('Urea');
  const dap = await shop.product('DAP', { gstRate: 5, hsnCode: '3105', defaultSellingPrice: 1349.5 });
  await shop.buy(urea, 100, {
    item: { batchNumber: 'LOT-U1', mfgDate: '2026-01-15', expiryDate: '2027-06-30', purchaseRate: 52.35 },
    purchase: { paidAmount: 1000 },
  });
  const dapBuy = await shop.buy(dap, 50, { item: { purchaseRate: 1200.25, sellingPrice: 1349.5 } });
  await supplierService.recordSupplierPayment(String(shop.supplier._id), { amount: 200 }, userId);
  await purchaseReturnService.processSupplierReturn({ productId: dap._id, purchaseId: dapBuy._id, quantity: 2, reason: 'Torn' }, userId);

  const farmer = await shop.customer('Farmer');
  await customerService.addNote(farmer._id, { text: 'Pays after harvest' }, userId);
  await customerService.addDocument(farmer._id, { title: 'ID', fileUrl: 'https://files.example.test/id.pdf' }, userId);

  const cashBill = await shop.sell(urea, 10);
  const credit = await shop.sell(urea, 5, { customerId: String(farmer._id), customerName: 'Farmer', customerMobile: farmer.mobile, paidAmount: 100 });
  await customerService.recordPayment(farmer._id, { amount: 150, invoiceId: String(credit._id) }, userId);
  await salesReturnService.createReturn(String(cashBill._id), { reason: 'Wet bag', items: [{ itemId: String(cashBill.items[0]._id), quantity: 1 }] }, userId);
  // DAP is set up at 5 % GST, so its bills are charged 5 %
  const dapLine = (qty) => [{ productId: String(dap._id), qty, price: 100, gstRate: 5 }];
  const cancelled = await shop.sell(dap, 3, { items: dapLine(3), customerId: String(farmer._id), customerName: 'Farmer', customerMobile: farmer.mobile, paidAmount: 0 });
  await salesInvoiceService.cancelInvoice(String(cancelled._id), userId, 'test');
  await shop.sell(dap, 4, { items: dapLine(4), customerId: String(farmer._id), customerName: 'Farmer', customerMobile: farmer.mobile, paidAmount: 0 });
  await productService.recordDamagedStock({ productId: String(urea._id), quantity: 1, reason: 'Wet' }, userId);

  await shopDiscountService.updateShopDiscount(userId, {
    isEnabled: true, discountType: 'percentage', discountValue: 2.5,
    applicabilityMode: 'SELECTED_CATEGORIES', applicableCategories: [String(shop.category._id), String(seeds._id)],
  });
  return { ...shop, urea, dap, seeds, farmer };
};

before(() => connectTestDb());
after(async () => {
  if (mongoose.connection.name !== SOURCE_DB) await useDatabase(SOURCE_DB);
  const conn = await getBackupDbConnection();
  if (conn.name.startsWith('vedixa_test_')) await conn.dropDatabase();
  await conn.close();
  await closeTestDb();
});

test('product validate hook (no next()): legacy fields carried over, stock never below zero, errors still reported', async () => {
  const shop = await createShop('Hook');
  const created = await shop.product('Urea');
  assert.equal(created.totalStock, 0);

  const negative = await Product.create({ userId: shop.userId, name: 'Negative', categoryId: shop.category._id, defaultUnitId: shop.unit._id, totalStock: -7 });
  assert.equal(negative.totalStock, 0);
  assert.equal((await Product.collection.findOne({ _id: negative._id })).totalStock, 0);

  // A product saved by an old version, with companyId/unitId instead of brandId/defaultUnitId
  const legacyId = new ObjectId();
  await Product.collection.insertOne({
    _id: legacyId, userId: shop.userId, name: 'Legacy', categoryId: shop.category._id,
    companyId: shop.brand._id, unitId: shop.unit._id, totalStock: -3, isActive: true,
  });
  const legacy = await Product.findById(legacyId);
  legacy.name = 'Legacy DAP';
  await legacy.save(); // defaultUnitId is required: this passes only because the hook ran before validation
  const raw = await Product.collection.findOne({ _id: legacyId });
  assert.ok(raw.brandId instanceof ObjectId);
  assert.equal(String(raw.brandId), String(shop.brand._id));
  assert.ok(raw.defaultUnitId instanceof ObjectId);
  assert.equal(String(raw.defaultUnitId), String(shop.unit._id));
  assert.equal(raw.totalStock, 0);

  await assert.rejects(
    Product.create({ userId: shop.userId, name: 'No category', defaultUnitId: shop.unit._id }),
    /Category is required/
  );
});

test('restore reads array element types the Mongoose 9 way and refuses to guess', () => {
  const categories = model('ShopDiscount').schema.path('applicableCategories');
  assert.equal(categories.caster, undefined, 'Mongoose 9 has no SchemaType.caster');
  assert.equal(arrayElementType(categories).instance, 'ObjectId');
  assert.equal(arrayElementType({ caster: { instance: 'ObjectId' } }).instance, 'ObjectId');
  assert.throws(() => arrayElementType({ path: 'mystery', instance: 'Array' }), /cannot tell what the array "mystery" holds/);

  // Old and large backups store IDs and dates as plain text
  const ids = [new ObjectId(), new ObjectId(), new ObjectId()];
  const discount = restoreTypes(model('ShopDiscount').schema, {
    _id: String(ids[0]), userId: String(ids[1]), applicableCategories: [String(ids[1]), String(ids[2])],
    startDate: '2026-04-01T00:00:00.000Z', notes: '5f0c0c0c0c0c0c0c0c0c0c0c',
  });
  assert.ok(discount._id instanceof ObjectId && discount.userId instanceof ObjectId);
  assert.ok(discount.applicableCategories.every((id) => id instanceof ObjectId));
  assert.deepEqual(discount.applicableCategories.map(String), [String(ids[1]), String(ids[2])]);
  assert.ok(discount.startDate instanceof Date);
  assert.equal(discount.notes, '5f0c0c0c0c0c0c0c0c0c0c0c', 'text that looks like an ID stays text');

  const bill = restoreTypes(model('SalesInvoice').schema, {
    _id: String(ids[0]), createdAt: '2026-05-01T10:00:00.000Z',
    items: [{ productId: String(ids[1]), quantity: 2, batchAllocations: [{ batchId: String(ids[2]), batchNumber: 'B1', quantity: 2 }] }],
  });
  assert.ok(bill.createdAt instanceof Date);
  assert.ok(bill.items[0].productId instanceof ObjectId);
  assert.ok(bill.items[0].batchAllocations[0].batchId instanceof ObjectId);
  assert.equal(bill.items[0].batchAllocations[0].quantity, 2);

  const plan = restoreTypes(model('SubscriptionPlan').schema, { features: ['GST', 'Billing'] });
  assert.deepEqual(plan.features, ['GST', 'Billing']);
});

test('backup → restore into a separate empty database: records, types, references, indexes and shops all match', async () => {
  const [a, b] = [await fullShop('A'), await fullShop('B')];
  const expected = await dump();
  const expectedCounts = await countsByShop();
  const expectedIndexes = await indexesOf();
  const expectedRefs = await referenceReport();
  assert.deepEqual(expectedRefs.broken, []);
  assert.ok(expectedRefs.checked > 100, `only ${expectedRefs.checked} references checked`);
  for (const collection of ['shopdiscounts', 'productbatches', 'purchasereturns', 'salesreturns', 'customerpayments', 'supplierledgers', 'stockledgers', 'customers']) {
    assert.ok(expected[collection]?.length, `test data has no ${collection}`);
  }

  // Two backups of the same data: one stored normally, one in the plain-text chunk format of older/large backups
  const typedId = (await backupService.createDatabaseBackup({ adminUser: null })).backupId;
  const plainId = (await backupService.createDatabaseBackup({ adminUser: null })).backupId;
  const backupConn = await getBackupDbConnection();
  const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(backupConn);
  const snapshotData = await loadBackupSnapshotData(backupConn, plainId);
  await ChunkModel.deleteMany({ backupId: plainId });
  const chunks = serializeSnapshotToChunks(snapshotData, 4000).map((c) => ({ ...c, payloadJson: JSON.stringify(EJSON.parse(c.payloadJson)) }));
  assert.ok(chunks.length > 3);
  assert.match(chunks.find((c) => c.payloadJson.includes('applicableCategories')).payloadJson, /"applicableCategories":\["[0-9a-f]{24}"/);
  await ChunkModel.insertMany(chunks.map((c) => ({ ...c, backupId: plainId })));
  await SnapshotModel.updateOne({ backupId: plainId }, { snapshotData: { __chunked: true, totalChunks: chunks.length } });
  await MetadataModel.updateOne({ backupId: plainId }, { formatVersion: 1, chunkCount: chunks.length, checksum: '' });

  for (const [label, backupId] of [['typed', typedId], ['plain text', plainId]]) {
    const target = `${SOURCE_DB}_restore_${label === 'typed' ? 't' : 'p'}`;
    await useDatabase(target, { fresh: true });
    assert.deepEqual(await dump(), {}, 'target database starts empty');

    const result = await restoreService.executeRestore({ backupId, confirmationText: 'RESTORE' });
    assert.equal(result.status, 'COMPLETED', `${label}: ${result.errorMessage}`);

    // Every collection and value, with exact BSON types. Known limit of the plain-text format (same before
    // Mongoose 9): fields the schema does not declare, such as the legacy product companyId/unitId left by
    // the first test, cannot be typed and come back as text. Declared fields are all exact.
    assert.deepEqual(await dump(), label === 'typed' ? expected : untypedLegacyFields(expected), `${label}: restored data differs`);
    assert.deepEqual(await countsByShop(), expectedCounts, `${label}: per-shop counts differ`);

    // The fields affected by the caster change, checked directly
    for (const shop of [a, b]) {
      const discount = await model('ShopDiscount').collection.findOne({ userId: shop.userId });
      assert.equal(discount.applicableCategories.length, 2);
      assert.ok(discount.applicableCategories.every((id) => id instanceof ObjectId), `${label}: category IDs came back as ${typeof discount.applicableCategories[0]}`);
      assert.deepEqual(discount.applicableCategories.map(String).sort(), [String(shop.category._id), String(shop.seeds._id)].sort());
      const batch = await model('ProductBatch').collection.findOne({ userId: shop.userId, batchNumber: 'LOT-U1' });
      assert.ok(batch.expiryDate instanceof Date && batch.purchaseId instanceof ObjectId);
      assert.equal(batch.expiryDate.toISOString().slice(0, 10), '2027-06-30');
      const sale = await model('SalesInvoice').collection.findOne({ userId: shop.userId, 'items.batchAllocations.0': { $exists: true } });
      assert.ok(sale.items[0].batchAllocations[0].batchId instanceof ObjectId);
      const item = await model('PurchaseItem').collection.findOne({ userId: shop.userId, productId: shop.dap._id });
      assert.equal(item.purchaseRate, 1200.25);
    }

    // References resolve inside the restored database
    assert.deepEqual(await referenceReport(), expectedRefs, `${label}: references differ`);

    // Indexes exist and unique rules are enforced on the restored data
    assert.deepEqual(await indexesOf(), expectedIndexes, `${label}: indexes differ`);
    let uniqueChecked = 0;
    for (const c of await mongoose.connection.db.collections()) {
      for (const index of await c.indexes()) {
        if (!index.unique || index.name === '_id_' || index.partialFilterExpression) continue;
        const doc = await c.findOne(Object.fromEntries(Object.keys(index.key).map((k) => [k, { $exists: true }])));
        if (!doc) continue;
        await assert.rejects(c.insertOne({ ...doc, _id: new ObjectId() }), (err) => err.code === 11000, `${c.collectionName}.${index.name}`);
        uniqueChecked += 1;
      }
    }
    assert.ok(uniqueChecked >= 5, `only ${uniqueChecked} unique indexes could be checked`);

    // Each shop sees only its own data, and can carry on working
    for (const [shop, other] of [[a, b], [b, a]]) {
      const { products } = await productService.getAllProducts({}, shop.userId);
      assert.deepEqual(products.map((p) => p.name).sort(), ['DAP', 'Urea']);
      assert.ok(products.every((p) => String(p.userId) === String(shop.userId)));
      assert.equal(await model('SalesInvoice').countDocuments({ userId: shop.userId, customerId: other.farmer._id }), 0);
    }
    const before = (await model('Product').findById(a.urea._id).lean()).totalStock;
    // The restored 2.5% category discount applies, so this bill is put on the farmer's account
    const next = await a.sell(a.urea, 1, { customerId: String(a.farmer._id), customerName: 'Farmer', customerMobile: a.farmer.mobile, paidAmount: 0 });
    assert.ok(next.totalAmount < 100, 'the restored discount applies');
    assert.equal(await model('SalesInvoice').countDocuments({ userId: a.userId, invoiceNumber: next.invoiceNumber }), 1);
    assert.equal((await model('Product').findById(a.urea._id).lean()).totalStock, before - 1);

    await mongoose.connection.dropDatabase();
  }
  await useDatabase(SOURCE_DB);
  assert.deepEqual(await dump(), expected, 'the source database was not touched');
});

test('returnDocument (replacing the deprecated `new` option) returns the same documents, with no Mongoose warning', async () => {
  const warnings = [];
  const onWarning = (w) => { if (w.code === 'MONGOOSE') warnings.push(w.message); };
  process.on('warning', onWarning);
  try {
    const shop = await createShop('Returns');
    const { userId } = shop;

    // The option itself: 'after' gives the updated document, 'before' the original, also with lean() and upsert
    const Brand = model('Brand');
    assert.equal((await Brand.findOneAndUpdate({ _id: shop.brand._id }, { name: 'B1' }, { returnDocument: 'after' })).name, 'B1');
    assert.equal((await Brand.findOneAndUpdate({ _id: shop.brand._id }, { name: 'B2' }, { returnDocument: 'before' }).lean()).name, 'B1');
    const upserted = await Brand.findOneAndUpdate({ userId, name: 'New brand' }, { $set: { isActive: true } }, { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true });
    assert.equal(upserted.name, 'New brand');

    // Masters, supplier and customer updates return the saved values (baseMaster and service paths)
    assert.equal((await brandService.updateBrand(String(shop.brand._id), { name: 'IFFCO Kisan' }, userId)).name, 'IFFCO Kisan');
    assert.equal((await categoryService.deactivateCategory(String(shop.category._id), userId)).isActive, false);
    assert.equal((await categoryService.restoreCategory(String(shop.category._id), userId)).isActive, true);
    assert.equal((await unitService.updateUnit(String(shop.unit._id), { name: 'Sack', shortName: 'Sk' }, userId)).name, 'Sack');
    assert.equal((await supplierService.updateSupplier(String(shop.supplier._id), { name: 'Renamed supplier' }, userId)).name, 'Renamed supplier');
    const farmer = await shop.customer('Farmer');
    assert.equal((await customerService.updateCustomer(String(farmer._id), { creditLimit: 5000 }, userId)).creditLimit, 5000);

    // Upserted settings come back as saved
    assert.equal((await shopSettingsService.updateSettings(userId, { pricesIncludeGst: true })).pricesIncludeGst, true);
    assert.equal((await shopDiscountService.updateShopDiscount(userId, { discountType: 'amount', discountValue: 7 })).discountValue, 7);

    // Stock: the repository returns the new total; purchases and sales leave product and batches in step
    const urea = await shop.product('Urea');
    await shop.buy(urea, 20);
    assert.equal((await productRepository.incrementStock(urea._id, 3, null, userId)).totalStock, 23);
    await productRepository.incrementStock(urea._id, -3, null, userId);
    const first = await shop.sell(urea, 5, { paidAmount: 0, customerId: String(farmer._id), customerName: 'Farmer', customerMobile: farmer.mobile });
    const second = await shop.sell(urea, 1, { paidAmount: 0, customerId: String(farmer._id), customerName: 'Farmer', customerMobile: farmer.mobile });
    const seq = (bill) => Number(bill.invoiceNumber.match(/(\d+)$/)[1]);
    assert.equal(seq(second), seq(first) + 1, 'the invoice counter returned its new value');
    const stock = async () => {
      const batches = await model('ProductBatch').find({ productId: urea._id, isDeleted: { $ne: true } }).lean();
      return [(await Product.findById(urea._id).lean()).totalStock, batches.reduce((s, b) => s + b.currentStock, 0)];
    };
    assert.deepEqual(await stock(), [14, 14]);

    // Cancel reads the bill as it was before the update ('before'): stock comes back exactly once
    await salesInvoiceService.cancelInvoice(String(first._id), userId, 'test');
    assert.deepEqual(await stock(), [19, 19]);
    await assert.rejects(salesInvoiceService.cancelInvoice(String(first._id), userId, 'again'));
    assert.deepEqual(await stock(), [19, 19]);
    // Restore claims the bill ('after') and takes the stock again
    await salesInvoiceService.restoreInvoice(String(first._id), userId);
    assert.deepEqual(await stock(), [14, 14]);

    // Damage write-off and supplier return update batch and product through returned documents
    await productService.recordDamagedStock({ productId: String(urea._id), quantity: 1, reason: 'Wet' }, userId);
    assert.deepEqual(await stock(), [13, 13]);
    const purchase = await model('Purchase').findOne({ userId }).lean();
    await purchaseReturnService.processSupplierReturn({ productId: urea._id, purchaseId: purchase._id, quantity: 2, reason: 'Torn' }, userId);
    assert.deepEqual(await stock(), [11, 11]);
  } finally {
    await new Promise((resolve) => setImmediate(resolve)); // warnings are emitted on the next tick
    process.off('warning', onWarning);
  }
  assert.deepEqual(warnings, []);
});

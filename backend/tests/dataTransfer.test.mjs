import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { COPY_COLLECTIONS } = await import('../src/modules/admin/services/dataTransfer.service.js');
const { DataTransfer } = await import('../src/modules/admin/models/dataTransfer.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { getBackupDbConnection } = await import('../src/config/backupDb.config.js');
const { getBackupModels } = await import('../src/modules/admin/models/backupAtlas.model.js');
const { Customer } = await import('../src/modules/customers/models/customer.model.js');
const { Product } = await import('../src/modules/products/models/product.model.js');
const { Brand } = await import('../src/modules/masters/models/brand.model.js');

let server;
before(async () => {
  await connectTestDb();
  // Backups live in a separate test database that connectTestDb does not drop
  for (const c of await (await getBackupDbConnection()).db.collections()) await c.deleteMany({});
  server = await startServer();
});
after(async () => { await server.close(); await closeTestDb(); });

/** Every record of a shop, by collection, as stored. */
const snapshot = async (userId) => {
  const out = {};
  for (const spec of COPY_COLLECTIONS) {
    out[spec.name] = await spec.Model.collection.find({ userId }).sort({ _id: 1 }).toArray();
  }
  return out;
};
const counts = (snap) => Object.fromEntries(Object.entries(snap).map(([k, v]) => [k, v.length]));
const idsIn = (value, out = new Set()) => {
  if (value instanceof mongoose.Types.ObjectId) out.add(String(value));
  else if (Array.isArray(value)) value.forEach((v) => idsIn(v, out));
  else if (value && typeof value === 'object' && !(value instanceof Date)) Object.values(value).forEach((v) => idsIn(v, out));
  return out;
};

test('shop data transfer copies a shop with new IDs, leaves the source untouched, and can be undone', async () => {
  const superAdmin = await adminAs(server, 'super_admin', 61);
  const admin = await adminAs(server, 'admin', 62);

  // Source: masters, a product bought and sold, a customer
  const src = await createShop('Source Agro');
  const urea = await src.product('Urea 45kg');
  const dap = await src.product('DAP 50kg');
  await src.buy(urea, 10);
  await src.buy(dap, 5);
  await src.customer('Ravi Kumar');
  await src.sell(urea, 2);

  // Destination: its own masters with the same names (linked, not duplicated) and a supplier
  const dst = await createShop('Destination Agro');
  const sourceBefore = await snapshot(src.userId);
  const destBefore = counts(await snapshot(dst.userId));
  const body = { sourceUserId: String(src.userId), destinationUserId: String(dst.userId) };

  // Super admin only
  assert.equal((await admin('POST', '/admin/data-transfer/preview', body)).status, 403);
  assert.equal((await admin('POST', '/admin/data-transfer', { ...body, confirmationText: 'COPY' })).status, 403);
  assert.equal((await admin('GET', '/admin/data-transfer/history')).status, 403);

  // Input checks
  let res = await superAdmin('POST', '/admin/data-transfer/preview', { sourceUserId: body.sourceUserId, destinationUserId: body.sourceUserId });
  assert.equal(res.status, 400);
  assert.match(res.json.message, /different shops/);
  res = await superAdmin('POST', '/admin/data-transfer/preview', { sourceUserId: body.sourceUserId, destinationUserId: String(admin.user._id) });
  assert.equal(res.status, 400, 'an admin account is not a shop');

  // Preview: counts, linking, no conflicts, nothing changed
  res = await superAdmin('POST', '/admin/data-transfer/preview', body);
  assert.equal(res.status, 200, res.text);
  const preview = res.data.preview;
  assert.equal(preview.canTransfer, true, JSON.stringify(preview.conflicts));
  assert.equal(preview.confirmationText, 'COPY');
  const row = (name) => preview.collections.find((c) => c.collection === name);
  assert.equal(row('products').toCopy, 2);
  assert.equal(row('brands').linked, 1, 'same-named brand is linked to the destination brand');
  assert.equal(row('brands').toCopy, 0);
  assert.equal(row('categories').linked, 1);
  assert.equal(row('units').linked, 1);
  assert.ok(row('salesInvoices').toCopy >= 1 && row('purchases').toCopy === 2);
  assert.equal(preview.totalToCopy, preview.collections.reduce((s, c) => s + c.toCopy, 0));
  assert.deepEqual(counts(await snapshot(dst.userId)), destBefore, 'preview writes nothing');

  // Typed confirmation is required
  res = await superAdmin('POST', '/admin/data-transfer', body);
  assert.equal(res.status, 400);
  res = await superAdmin('POST', '/admin/data-transfer', { ...body, confirmationText: 'copy' });
  assert.equal(res.status, 400);

  res = await superAdmin('POST', '/admin/data-transfer', { ...body, confirmationText: 'COPY' });
  assert.equal(res.status, 201, res.text);
  const transfer = res.data.transfer;
  assert.equal(transfer.status, 'COMPLETED');
  assert.equal(transfer.totalCopied, preview.totalToCopy);
  assert.equal(transfer.canUndo, true);
  assert.equal(transfer.undoBlockedReason, null);
  assert.equal(transfer.createdIds, undefined, 'internal id lists are not sent to the browser');
  assert.deepEqual(transfer.collections.find((c) => c.collection === 'products'), { collection: 'products', label: 'Products', copied: 2, linked: 0, skipped: 0 });

  // Source unchanged, record for record
  assert.deepEqual(await snapshot(src.userId), sourceBefore);

  // Destination: new IDs only, every reference points inside the destination
  const destAfter = await snapshot(dst.userId);
  const sourceIds = new Set(Object.values(sourceBefore).flat().flatMap((d) => [...idsIn(d)]));
  sourceIds.add(String(src.userId));
  for (const [name, docs] of Object.entries(destAfter)) {
    for (const d of docs) {
      const leaked = [...idsIn(d)].filter((id) => sourceIds.has(id));
      assert.deepEqual(leaked, [], `${name} ${d._id} still points at source records`);
    }
  }
  assert.equal(destAfter.products.length, destBefore.products + 2);
  const copiedUrea = destAfter.products.find((p) => p.name === 'Urea 45kg');
  assert.equal(String(copiedUrea.brandId), String(dst.brand._id), 'product relinked to the destination brand');
  assert.equal(String(copiedUrea.categoryId), String(dst.category._id));
  assert.equal(copiedUrea.totalStock, (await Product.findById(urea._id).lean()).totalStock);
  const destProductIds = new Set(destAfter.products.map((p) => String(p._id)));
  for (const item of destAfter.purchaseItems) assert.ok(destProductIds.has(String(item.productId)));
  for (const inv of destAfter.salesInvoices) for (const it of inv.items) assert.ok(destProductIds.has(String(it.productId)));
  const destPurchaseIds = new Set(destAfter.purchases.map((p) => String(p._id)));
  for (const item of destAfter.purchaseItems) assert.ok(destPurchaseIds.has(String(item.purchaseId)));

  // Audit and recovery point
  const audit = await AdminAuditLog.findOne({ action: 'SHOP_DATA_COPIED' }).lean();
  assert.ok(audit && String(audit.targetId) === String(dst.userId));
  assert.match(transfer.safetyBackupId, /^SHOP-/);
  const { MetadataModel } = getBackupModels(await getBackupDbConnection());
  const safety = await MetadataModel.findOne({ backupId: transfer.safetyBackupId }).lean();
  assert.equal(safety.status, 'COMPLETED');
  assert.equal(safety.scope, 'SHOP');

  // A second copy into the same shop is refused: the products are already there
  res = await superAdmin('POST', '/admin/data-transfer/preview', body);
  assert.equal(res.data.preview.canTransfer, false);
  assert.ok(res.data.preview.conflicts.some((c) => c.collection === 'products' && c.type === 'DUPLICATE'));
  res = await superAdmin('POST', '/admin/data-transfer', { ...body, confirmationText: 'COPY' });
  assert.equal(res.status, 409);
  assert.equal(await DataTransfer.countDocuments({ status: 'COMPLETED' }), 1);

  // History
  res = await superAdmin('GET', '/admin/data-transfer/history');
  assert.equal(res.status, 200);
  assert.equal(res.data.transfers[0].transferId, transfer.transferId);

  // New activity in the destination blocks undo; the safety backup is named instead
  const walkIn = await Customer.create({ userId: dst.userId, name: 'New after copy', mobile: '7000000999' });
  res = await superAdmin('GET', `/admin/data-transfer/${transfer._id}`);
  assert.match(res.data.transfer.undoBlockedReason, /new customers/);
  res = await superAdmin('POST', `/admin/data-transfer/${transfer._id}/undo`, { confirmationText: 'UNDO' });
  assert.equal(res.status, 409);
  assert.match(res.json.message, new RegExp(transfer.safetyBackupId));
  await Customer.deleteOne({ _id: walkIn._id });

  res = await superAdmin('POST', `/admin/data-transfer/${transfer._id}/undo`, { confirmationText: 'yes' });
  assert.equal(res.status, 400);
  res = await superAdmin('POST', `/admin/data-transfer/${transfer._id}/undo`, { confirmationText: 'UNDO' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.transfer.status, 'UNDONE');
  assert.deepEqual(counts(await snapshot(dst.userId)), destBefore, 'undo removes exactly what was copied');
  assert.deepEqual(await snapshot(src.userId), sourceBefore);
  assert.ok(await AdminAuditLog.exists({ action: 'SHOP_DATA_COPY_UNDONE' }));
  res = await superAdmin('POST', `/admin/data-transfer/${transfer._id}/undo`, { confirmationText: 'UNDO' });
  assert.equal(res.status, 400, 'an undone copy cannot be undone again');

  // References to another shop's records block the copy (tenant isolation)
  const other = await createShop('Other Agro');
  const empty = await createShop('Empty Agro');
  await Product.collection.updateOne({ _id: dap._id }, { $set: { brandId: other.brand._id } });
  res = await superAdmin('POST', '/admin/data-transfer/preview', { sourceUserId: body.sourceUserId, destinationUserId: String(empty.userId) });
  assert.equal(res.status, 200);
  assert.equal(res.data.preview.canTransfer, false);
  assert.ok(res.data.preview.conflicts.some((c) => c.type === 'FOREIGN_REFERENCE' && c.collection === 'brands'));
  assert.ok(await Brand.exists({ _id: other.brand._id }), 'the other shop is untouched');
});

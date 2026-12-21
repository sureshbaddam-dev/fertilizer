import crypto from 'crypto';
import mongoose from 'mongoose';
import { DataTransfer } from '../models/dataTransfer.model.js';
import { User } from '../../auth/user.model.js';
import { ShopSettings } from '../../settings/models/shopSettings.model.js';
import { ShopDiscount } from '../../settings/models/shopDiscount.model.js';
import { Brand } from '../../masters/models/brand.model.js';
import { Category } from '../../masters/models/category.model.js';
import { Company } from '../../masters/models/company.model.js';
import { Unit } from '../../masters/models/unit.model.js';
import { Customer } from '../../customers/models/customer.model.js';
import { CustomerPayment } from '../../customers/models/customerPayment.model.js';
import { Supplier } from '../../suppliers/models/supplier.model.js';
import { SupplierLedger } from '../../suppliers/models/supplierLedger.model.js';
import { Product } from '../../products/models/product.model.js';
import { ProductBatch } from '../../products/models/productBatch.model.js';
import { Purchase } from '../../purchases/models/purchase.model.js';
import { PurchaseItem } from '../../purchases/models/purchaseItem.model.js';
import { PurchaseReturn } from '../../purchases/models/purchaseReturn.model.js';
import { StockLedger } from '../../purchases/models/stockLedger.model.js';
import { SalesInvoice } from '../../sales/models/salesInvoice.model.js';
import { SalesReturn } from '../../sales/models/salesReturn.model.js';
import { InvoiceCounter } from '../../sales/models/invoiceCounter.model.js';
import { backupService } from './backup.service.js';
import { acquireJobLock, readJobLock, LOCK_LEASE_MS, RESTORE_LOCK } from './backupJobLock.service.js';
import { getMerchantUserFilter, logAdminAuditAction } from './admin.service.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { isTransactionUnsupportedError } from '../../../utils/transaction.utils.js';
import { invalidateShopDiscountCache } from '../../../utils/shopSettingsCache.utils.js';
import { logger } from '../../../config/logger.config.js';

const { ObjectId } = mongoose.Types;
const BAD = HTTP_STATUS.BAD_REQUEST;
export const MAX_TRANSFER_RECORDS = 50000;
const TRANSACTION_LIMIT = 20000;
const INSERT_BATCH = 500;
export const CONFIRMATION_TEXT = 'COPY';

// What is copied, in insert order. Users, shop settings (the destination keeps its own name and GST
// details), subscriptions, payments to VEDIXA, support tickets and push devices are never copied.
export const COPY_COLLECTIONS = [
  { name: 'shopDiscounts', label: 'Discount settings', Model: ShopDiscount, singleton: true },
  { name: 'companies', label: 'Companies', Model: Company, linkKey: (r) => norm(r.name) },
  { name: 'brands', label: 'Brands', Model: Brand, linkKey: (r) => norm(r.name) },
  { name: 'categories', label: 'Categories', Model: Category, linkKey: (r) => r.slug || norm(r.name), linkField: 'slug' },
  { name: 'units', label: 'Units', Model: Unit, linkKey: (r) => norm(r.name) },
  { name: 'customers', label: 'Customers', Model: Customer },
  { name: 'suppliers', label: 'Suppliers', Model: Supplier },
  { name: 'products', label: 'Products', Model: Product },
  { name: 'purchases', label: 'Purchases', Model: Purchase },
  { name: 'productBatches', label: 'Stock batches', Model: ProductBatch },
  { name: 'purchaseItems', label: 'Purchase items', Model: PurchaseItem },
  { name: 'purchaseReturns', label: 'Purchase returns', Model: PurchaseReturn },
  { name: 'salesInvoices', label: 'Sales invoices', Model: SalesInvoice },
  { name: 'salesReturns', label: 'Sales returns', Model: SalesReturn },
  { name: 'customerPayments', label: 'Customer payments', Model: CustomerPayment },
  { name: 'supplierLedgers', label: 'Supplier ledger', Model: SupplierLedger },
  { name: 'stockLedgers', label: 'Stock ledger', Model: StockLedger },
  { name: 'invoiceCounters', label: 'Number series', Model: InvoiceCounter },
];
// Activity in the destination after a copy makes undo unsafe
const ACTIVITY_COLLECTIONS = ['customers', 'suppliers', 'products', 'purchases', 'productBatches', 'purchaseItems', 'purchaseReturns', 'salesInvoices', 'salesReturns', 'customerPayments', 'supplierLedgers', 'stockLedgers'];

function norm(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

const isOid = (v) => v instanceof ObjectId;

/** Every _id at any depth (top level and embedded rows). */
const collectIds = (value, out) => {
  if (Array.isArray(value)) { value.forEach((v) => collectIds(v, out)); return; }
  if (value && typeof value === 'object' && !isOid(value) && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    if (isOid(value._id)) out.push(value._id);
    for (const [k, v] of Object.entries(value)) if (k !== '_id') collectIds(v, out);
  }
};

/** A copy with every ObjectId found in the map replaced; other ObjectIds are reported to `leftover`. */
const relink = (value, map, leftover) => {
  if (isOid(value)) {
    const mapped = map.get(String(value));
    if (mapped) return mapped;
    leftover.add(String(value));
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => relink(v, map, leftover));
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = relink(v, map, leftover);
    return out;
  }
  return value;
};

const shopLabel = async (user) => {
  const settings = await ShopSettings.findOne({ userId: user._id }, 'shopName').lean();
  return { userId: user._id, shopName: settings?.shopName || '', ownerName: user.ownerName, mobile: user.mobile, label: settings?.shopName || user.ownerName };
};

const loadShops = async (sourceUserId, destinationUserId) => {
  if (!mongoose.isValidObjectId(sourceUserId) || !mongoose.isValidObjectId(destinationUserId)) {
    throw new AppError('Choose a source shop and a destination shop.', BAD);
  }
  if (String(sourceUserId) === String(destinationUserId)) {
    throw new AppError('The source and destination must be different shops.', BAD);
  }
  const shops = await User.find({ _id: { $in: [sourceUserId, destinationUserId] }, ...getMerchantUserFilter() }, 'ownerName mobile').lean();
  const source = shops.find((u) => String(u._id) === String(sourceUserId));
  const destination = shops.find((u) => String(u._id) === String(destinationUserId));
  if (!source || !destination) throw new AppError('Both shops must be existing shop accounts.', BAD);
  return { source, destination };
};

/** Unique indexes of a model as [{ keys, partial }] */
const uniqueIndexes = (Model) => Model.schema.indexes()
  .filter(([, o]) => o?.unique)
  .map(([keys, o]) => ({ keys: Object.keys(keys), partial: o.partialFilterExpression || null }));

const matchesPartial = (doc, partial) => !partial || Object.entries(partial).every(([k, v]) => (typeof v === 'object' ? true : doc[k] === v));

export const dataTransferService = {
  /**
   * Reads the source shop and works out exactly what a copy would insert, link or skip, and every
   * conflict that blocks it. Changes nothing.
   */
  async buildPlan(sourceUserId, destinationUserId) {
    const { source, destination } = await loadShops(sourceUserId, destinationUserId);
    const srcId = source._id;
    const dstId = destination._id;

    const idMap = new Map([[String(srcId), dstId]]);
    const plan = [];
    const conflicts = [];
    const warnings = [];
    let total = 0;

    // 1. Read the source and decide link / skip / copy for each record
    for (const spec of COPY_COLLECTIONS) {
      const records = await spec.Model.collection.find({ userId: srcId }).toArray();
      const entry = { ...spec, records: [], linked: 0, skipped: 0, sourceCount: records.length };
      if (spec.singleton) {
        const existing = await spec.Model.collection.countDocuments({ userId: dstId });
        if (existing) { entry.skipped = records.length; records.forEach((r) => idMap.set(String(r._id), null)); }
        else entry.records = records;
      } else if (spec.linkKey) {
        const destRecords = await spec.Model.collection.find({ userId: dstId }).toArray();
        const byKey = new Map(destRecords.map((r) => [spec.linkKey(r), r._id]));
        for (const r of records) {
          const match = byKey.get(spec.linkKey(r));
          if (match) { idMap.set(String(r._id), match); entry.linked += 1; } else entry.records.push(r);
        }
      } else {
        entry.records = records;
      }
      total += entry.records.length;
      plan.push(entry);
    }

    const tooLarge = total > MAX_TRANSFER_RECORDS;
    if (tooLarge) {
      conflicts.push({ collection: 'all', type: 'TOO_LARGE', count: total, message: `The copy would insert ${total} records; the limit is ${MAX_TRANSFER_RECORDS}.`, examples: [] });
    }

    // 2. New IDs for every record and embedded row that will be inserted
    for (const entry of plan) {
      for (const r of entry.records) {
        const ids = [];
        collectIds(r, ids);
        for (const id of ids) if (!idMap.has(String(id))) idMap.set(String(id), new ObjectId());
      }
    }

    // 3. Relink every reference; remember IDs that point outside the copy
    const leftover = new Set();
    const now = new Date();
    for (const entry of plan) {
      entry.docs = entry.records.map((r) => {
        const doc = relink(r, idMap, leftover);
        doc.userId = dstId;
        if ('updatedAt' in doc) doc.updatedAt = now;
        return doc;
      });
      // Purchase return numbers are unique across all shops: copies get the destination's shop code,
      // as the app itself does when a number is taken
      if (entry.name === 'purchaseReturns') {
        const code = String(dstId).slice(-4).toUpperCase();
        entry.docs.forEach((d) => { d.returnNumber = `${d.returnNumber}-${code}`; });
      }
    }
    // Records dropped because the destination already has its own (singletons) must not be referenced
    for (const [oldId, newId] of idMap) if (newId === null) leftover.add(oldId);

    // 4. References to records of another shop, or to skipped records, block the copy
    if (leftover.size) {
      const ids = [...leftover].map((id) => new ObjectId(id));
      for (const spec of COPY_COLLECTIONS) {
        const foreign = await spec.Model.collection.countDocuments({ _id: { $in: ids } });
        if (foreign) {
          conflicts.push({ collection: spec.name, type: 'FOREIGN_REFERENCE', count: foreign, message: `${foreign} reference(s) point to ${spec.label.toLowerCase()} that are not part of this copy (another shop's records, or the destination's existing settings).`, examples: [] });
        }
      }
      const otherShops = await User.countDocuments({ _id: { $in: ids }, ...getMerchantUserFilter() });
      if (otherShops) conflicts.push({ collection: 'users', type: 'FOREIGN_REFERENCE', count: otherShops, message: 'Some records point to another shop account.', examples: [] });
    }

    // 5. Business duplicates already in the destination
    const byName = Object.fromEntries(plan.map((e) => [e.name, e]));
    const dupCheck = async (entry, field, { label, blocking = true, filter = () => true, compare = norm } = {}) => {
      const values = [...new Set(entry.docs.filter(filter).map((d) => d[field]).filter((v) => v !== undefined && v !== null && String(v).trim() !== ''))];
      if (!values.length) return;
      const existing = await entry.Model.collection.find({ userId: dstId, [field]: { $exists: true, $ne: '' } }, { projection: { [field]: 1 } }).toArray();
      const have = new Set(existing.map((d) => compare(d[field])));
      const hits = values.filter((v) => have.has(compare(v)));
      if (!hits.length) return;
      (blocking ? conflicts : warnings).push({
        collection: entry.name, type: blocking ? 'DUPLICATE' : 'POSSIBLE_DUPLICATE', count: hits.length,
        message: `${hits.length} ${entry.label.toLowerCase()} with the same ${label} already exist in the destination.`,
        examples: hits.slice(0, 5).map(String),
      });
    };
    await dupCheck(byName.customers, 'mobile', { label: 'mobile number', filter: (d) => d.customerType === 'ADDED', compare: (v) => String(v).replace(/\D/g, '').slice(-10) });
    await dupCheck(byName.customers, 'name', { label: 'name', blocking: false });
    await dupCheck(byName.suppliers, 'mobile', { label: 'mobile number', compare: (v) => String(v).replace(/\D/g, '').slice(-10) });
    await dupCheck(byName.suppliers, 'name', { label: 'name', blocking: false });
    await dupCheck(byName.products, 'name', { label: 'name' });

    // 6. Anything a unique index would refuse (invoice, purchase and credit-note numbers, number series...)
    for (const entry of plan) {
      for (const { keys, partial } of uniqueIndexes(entry.Model)) {
        const docs = entry.docs.filter((d) => matchesPartial(d, partial));
        if (!docs.length) continue;
        let hits = 0;
        const examples = [];
        for (let i = 0; i < docs.length; i += INSERT_BATCH) {
          const or = docs.slice(i, i + INSERT_BATCH).map((d) => Object.fromEntries(keys.map((k) => [k, d[k] ?? null])));
          const found = await entry.Model.collection.find({ $or: or, ...(partial || {}) }, { projection: Object.fromEntries(keys.map((k) => [k, 1])) }).toArray();
          hits += found.length;
          for (const f of found) if (examples.length < 5) examples.push(keys.filter((k) => k !== 'userId').map((k) => f[k]).join(' / '));
        }
        if (hits) {
          conflicts.push({
            collection: entry.name, type: 'DUPLICATE', count: hits,
            message: `${hits} ${entry.label.toLowerCase()} would repeat a ${keys.filter((k) => k !== 'userId').join(' + ')} that already exists.`,
            examples,
          });
        }
      }
    }

    return {
      source, destination, plan, conflicts, warnings, total, tooLarge,
      summary: plan.map((e) => ({ collection: e.name, label: e.label, sourceCount: e.sourceCount, toCopy: e.docs.length, linked: e.linked, skipped: e.skipped })),
    };
  },

  async preview({ sourceUserId, destinationUserId }) {
    const p = await this.buildPlan(sourceUserId, destinationUserId);
    const [source, destination] = await Promise.all([shopLabel(p.source), shopLabel(p.destination)]);
    const destinationCounts = {};
    for (const spec of COPY_COLLECTIONS) destinationCounts[spec.name] = await spec.Model.collection.countDocuments({ userId: p.destination._id });
    return {
      source,
      destination,
      collections: p.summary.map((s) => ({ ...s, destinationCount: destinationCounts[s.collection] })),
      totalToCopy: p.total,
      conflicts: p.conflicts,
      warnings: p.warnings,
      canTransfer: p.conflicts.length === 0 && p.total > 0,
      confirmationText: CONFIRMATION_TEXT,
      notCopied: ['Shop login and owner account', 'Shop settings (name, GST, address, invoice layout)', 'Subscription, payments to VEDIXA and coupons', 'Support tickets and notifications'],
    };
  },

  /** Copy. Source untouched; destination gets new IDs. Refused while any conflict exists. */
  async execute({ sourceUserId, destinationUserId, confirmationText }, adminUser, req = null) {
    if (confirmationText !== CONFIRMATION_TEXT) {
      throw new AppError(`Type ${CONFIRMATION_TEXT} to confirm the copy.`, BAD);
    }
    const transferId = `XFER-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const lock = await acquireJobLock(RESTORE_LOCK, transferId);
    if (!lock) throw new AppError('A restore or another shop copy is running. Try again when it has finished.', HTTP_STATUS.CONFLICT);

    let record = null;
    try {
      const plan = await this.buildPlan(sourceUserId, destinationUserId);
      if (plan.conflicts.length) {
        throw new AppError('The copy has conflicts. Run the preview again and resolve them first.', HTTP_STATUS.CONFLICT);
      }
      if (!plan.total) throw new AppError('The source shop has no records to copy.', BAD);
      const [srcLabel, dstLabel] = await Promise.all([shopLabel(plan.source), shopLabel(plan.destination)]);

      // Recovery point: the destination as it was, before anything is inserted
      const safety = await backupService.createShopBackup({ shopId: String(plan.destination._id), adminUser, req, restoreLockJobId: transferId });
      lock.assertHeld();

      const counts = Object.fromEntries(plan.plan.map((e) => [e.name, { copied: e.docs.length, linked: e.linked, skipped: e.skipped }]));
      const createdIds = Object.fromEntries(plan.plan.filter((e) => e.docs.length).map((e) => [e.name, e.docs.map((d) => d._id)]));
      record = await DataTransfer.create({
        transferId,
        sourceUserId: plan.source._id,
        destinationUserId: plan.destination._id,
        sourceLabel: `${srcLabel.label} (${srcLabel.mobile})`,
        destinationLabel: `${dstLabel.label} (${dstLabel.mobile})`,
        status: 'RUNNING',
        safetyBackupId: safety?.backupId || null,
        counts,
        totalCopied: plan.total,
        createdIds,
        startedBy: { adminId: adminUser._id, adminName: adminUser.ownerName },
      });

      const insertAll = async (session) => {
        for (const entry of plan.plan) {
          for (let i = 0; i < entry.docs.length; i += INSERT_BATCH) {
            lock.assertHeld();
            await entry.Model.collection.insertMany(entry.docs.slice(i, i + INSERT_BATCH), { ordered: true, ...(session ? { session } : {}) });
          }
        }
      };

      let usedTransaction = false;
      if (plan.total <= TRANSACTION_LIMIT) {
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(() => insertAll(session));
          usedTransaction = true;
        } catch (err) {
          if (!isTransactionUnsupportedError(err)) throw err;
        } finally {
          await session.endSession();
        }
      }
      if (!usedTransaction) {
        try {
          await insertAll(null);
        } catch (err) {
          // Without a transaction: remove exactly what was inserted
          await this.removeCreated(createdIds, null);
          throw err;
        }
      }

      await DataTransfer.updateOne({ _id: record._id }, { $set: { status: 'COMPLETED', usedTransaction, completedAt: new Date() } });
      if (counts.shopDiscounts?.copied) await invalidateShopDiscountCache(plan.destination._id).catch(() => {});
      await logAdminAuditAction({
        adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
        action: 'SHOP_DATA_COPIED', targetType: 'SHOP', targetId: plan.destination._id, targetName: dstLabel.label,
        details: `Copied ${plan.total} records from ${srcLabel.label} to ${dstLabel.label} (${transferId}). Source unchanged. Safety backup ${safety?.backupId || '-'}.`,
        newValue: { transferId, counts }, req,
      });
      return this.get(record._id);
    } catch (err) {
      if (record) {
        await DataTransfer.updateOne({ _id: record._id }, { $set: { status: 'FAILED', createdIds: {}, errorMessage: err instanceof AppError ? err.message : 'The copy failed; nothing was kept.', completedAt: new Date() } });
        await logAdminAuditAction({
          adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
          action: 'SHOP_DATA_COPY_FAILED', targetType: 'SHOP', targetId: destinationUserId, targetName: record.destinationLabel,
          details: `Shop data copy ${transferId} failed; inserted records were removed.`, req,
        });
      }
      if (!(err instanceof AppError)) logger.error(`[data-transfer] ${transferId} failed: ${err.message}`);
      throw err instanceof AppError ? err : new AppError('The copy failed and nothing was kept. Check System Health for details.', HTTP_STATUS.CONFLICT);
    } finally {
      await lock.release();
    }
  },

  async removeCreated(createdIds, session) {
    for (const spec of [...COPY_COLLECTIONS].reverse()) {
      const ids = createdIds[spec.name];
      if (ids?.length) await spec.Model.collection.deleteMany({ _id: { $in: ids } }, session ? { session } : {});
    }
  },

  /**
   * Removes the records a copy inserted, only while the destination has not used them: no record was
   * added to the destination since, and no copied record was changed. Otherwise the safety backup is the way back.
   */
  async undo(id, { confirmationText } = {}, adminUser, req = null) {
    if (confirmationText !== 'UNDO') throw new AppError('Type UNDO to confirm.', BAD);
    if (!mongoose.isValidObjectId(id)) throw new AppError('Transfer not found.', HTTP_STATUS.NOT_FOUND);
    const lock = await acquireJobLock(RESTORE_LOCK, `UNDO-${id}`);
    if (!lock) throw new AppError('A restore or shop copy is running. Try again when it has finished.', HTTP_STATUS.CONFLICT);
    try {
      const t = await DataTransfer.findById(id).lean();
      if (!t) throw new AppError('Transfer not found.', HTTP_STATUS.NOT_FOUND);
      if (!this.serialize(t).canUndo) throw new AppError('Only a completed copy, or one cut off by a restart, can be undone.', BAD);
      const reason = await this.undoBlocker(t);
      if (reason) throw new AppError(reason, HTTP_STATUS.CONFLICT);

      const toObjectIds = (list) => (list || []).map((x) => new ObjectId(String(x)));
      const createdIds = Object.fromEntries(Object.entries(t.createdIds || {}).map(([k, v]) => [k, toObjectIds(v)]));
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(() => this.removeCreated(createdIds, session));
      } catch (err) {
        if (!isTransactionUnsupportedError(err)) throw err;
        await this.removeCreated(createdIds, null);
      } finally {
        await session.endSession();
      }
      await DataTransfer.updateOne({ _id: t._id }, { $set: { status: 'UNDONE', undoneAt: new Date(), undoneBy: { adminId: adminUser._id, adminName: adminUser.ownerName } } });
      await logAdminAuditAction({
        adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
        action: 'SHOP_DATA_COPY_UNDONE', targetType: 'SHOP', targetId: t.destinationUserId, targetName: t.destinationLabel,
        details: `Undid shop data copy ${t.transferId}: removed the records it inserted (${t.status === 'FAILED' ? 'clean-up after a failed copy' : `${t.totalCopied} records`}).`, req,
      });
      return this.get(t._id);
    } finally {
      await lock.release();
    }
  },

  async undoBlocker(t) {
    // Anything created in the destination since the copy started, other than the copy itself, is new activity
    const since = ObjectId.createFromTime(Math.floor(new Date(t.createdAt).getTime() / 1000));
    for (const name of ACTIVITY_COLLECTIONS) {
      const spec = COPY_COLLECTIONS.find((s) => s.name === name);
      const mine = (t.createdIds?.[name] || []).map((x) => new ObjectId(String(x)));
      const added = await spec.Model.collection.countDocuments({ userId: t.destinationUserId, _id: { $gte: since, $nin: mine } });
      if (added) return `The destination shop has new ${spec.label.toLowerCase()} since the copy, so it cannot be undone automatically. Restore the safety backup ${t.safetyBackupId || ''} instead.`.trim();
    }
    const changedAfter = new Date(t.completedAt || t.updatedAt || t.createdAt);
    for (const [name, list] of Object.entries(t.createdIds || {})) {
      const spec = COPY_COLLECTIONS.find((s) => s.name === name);
      const changed = await spec.Model.collection.countDocuments({ _id: { $in: list.map((x) => new ObjectId(String(x))) }, updatedAt: { $gt: changedAfter } });
      if (changed) return `Some copied ${spec.label.toLowerCase()} were changed after the copy, so it cannot be undone automatically. Restore the safety backup ${t.safetyBackupId || ''} instead.`.trim();
    }
    return null;
  },

  serialize(t) {
    return {
      _id: t._id,
      transferId: t.transferId,
      sourceUserId: t.sourceUserId,
      destinationUserId: t.destinationUserId,
      sourceLabel: t.sourceLabel,
      destinationLabel: t.destinationLabel,
      status: t.status,
      usedTransaction: t.usedTransaction,
      safetyBackupId: t.safetyBackupId,
      collections: COPY_COLLECTIONS.filter((c) => t.counts?.[c.name]).map((c) => ({ collection: c.name, label: c.label, ...t.counts[c.name] })),
      totalCopied: t.totalCopied,
      errorMessage: t.errorMessage,
      startedBy: t.startedBy?.adminName || '',
      createdAt: t.createdAt,
      completedAt: t.completedAt,
      undoneAt: t.undoneAt,
      undoneBy: t.undoneBy?.adminName || '',
      // Completed copies, and copies cut off by a restart, can have their inserted records removed
      canUndo: t.status === 'COMPLETED' || (t.status === 'FAILED' && /^Interrupted/.test(t.errorMessage || '')),
    };
  },

  /**
   * A copy still RUNNING while nobody holds the lock was cut off (server restart). It is marked FAILED; any
   * records it managed to insert can then be removed with undo.
   */
  async recoverInterrupted() {
    const lock = await readJobLock(RESTORE_LOCK);
    await DataTransfer.updateMany(
      { status: 'RUNNING', transferId: { $ne: lock?.jobId || null }, updatedAt: { $lt: new Date(Date.now() - LOCK_LEASE_MS) } },
      { $set: { status: 'FAILED', completedAt: new Date(), errorMessage: 'Interrupted: the server stopped during the copy. Use Undo to remove anything it inserted.' } }
    );
  },

  async get(id) {
    if (!mongoose.isValidObjectId(id)) throw new AppError('Transfer not found.', HTTP_STATUS.NOT_FOUND);
    await this.recoverInterrupted();
    const t = await DataTransfer.findById(id).lean();
    if (!t) throw new AppError('Transfer not found.', HTTP_STATUS.NOT_FOUND);
    const view = this.serialize(t);
    if (t.status === 'COMPLETED' || t.status === 'FAILED') view.undoBlockedReason = await this.undoBlocker(t);
    return view;
  },

  async history(query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 10));
    await this.recoverInterrupted();
    const [items, total] = await Promise.all([
      DataTransfer.find({}, { createdIds: 0 }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      DataTransfer.countDocuments(),
    ]);
    return { transfers: items.map((t) => this.serialize(t)), pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
  },
};

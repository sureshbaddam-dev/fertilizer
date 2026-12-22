import crypto from 'crypto';
import mongoose from 'mongoose';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { getRestoreHistoryModel } from '../models/restoreAtlas.model.js';
import {
  assertSnapshotMatchesStats, backupService, loadBackupRecordsWhere, loadBackupSnapshotData, verifyBackupData,
} from './backup.service.js';
import { acquireJobLock, RESTORE_LOCK } from './backupJobLock.service.js';
import { getMerchantUserFilter, logAdminAuditAction } from './admin.service.js';
import { shopDirectoryService } from './shopDirectory.service.js';
import { restoreTypes } from './restore.service.js';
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
import { UserSubscription } from '../../subscription/userSubscription.model.js';
import { PaymentOrder } from '../../subscription/paymentOrder.model.js';
import { SupportTicket } from '../../support/supportTicket.model.js';
import { PushSubscription } from '../../notifications/models/pushSubscription.model.js';
import { SubscriptionHistory } from '../models/subscriptionHistory.model.js';
import { customerService } from '../../customers/services/customer.service.js';
import { supplierService } from '../../suppliers/services/supplier.service.js';
import { subscriptionService } from '../../subscription/subscription.service.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { isTransactionUnsupportedError } from '../../../utils/transaction.utils.js';
import { invalidateShopDiscountCache, invalidateShopSettingsCache } from '../../../utils/shopSettingsCache.utils.js';
import { logger } from '../../../config/logger.config.js';

/*
 * Restoring one shop's data from a backup into an existing shop (the same shop, or another one), adding
 * only what the destination is missing.
 *
 * Every record of the backup ends up in exactly one group:
 *  EXISTING    the destination already has it (same record ID in the same shop, or the same business key with
 *              the same important data). Kept as it is; records that refer to it are linked to it.
 *  NEW         missing in the destination; inserted. In another shop it gets new IDs, and every reference in
 *              it is pointed at the destination's records.
 *  CONFLICT    the same business key with different important data. Nothing is overwritten and nothing is
 *              linked to it; it is skipped.
 *  UNRESOLVED  it refers to a record that will not be in the destination (a conflict, a skipped record, or
 *              another shop's data). Skipped, and so is everything that refers to it.
 *  SKIPPED     not added on purpose (see the reason): a line, payment, return or ledger entry whose parent
 *              record already exists in the destination, or account data that belongs to the backup's shop.
 * Destination records are never changed, except the figures that must follow from the added records:
 * stock of batches that receive added stock movements, product stock totals, invoice number series (only
 * raised), and customer and supplier balances (recalculated by their usual calculators).
 */

const { ObjectId } = mongoose.Types;
const BAD = HTTP_STATUS.BAD_REQUEST;
export const RESTORE_CONFIRMATION = 'RESTORE';
const INSERT_BATCH = 500;
const TRANSACTION_LIMIT = 20000;
const DETAIL_LIMIT = 300;

const isOid = (v) => v instanceof ObjectId || v?._bsontype === 'ObjectId' || v?._bsontype === 'ObjectID';
const sid = (v) => (v === null || v === undefined ? '' : String(v));
const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const money = (v) => Math.round((Number(v) || 0) * 100);
const istDay = (d) => (d ? new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 10) : '');
const mobile10 = (v) => {
  const digits = String(v ?? '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  const last = digits.slice(-10);
  return /^(\d)\1{9}$/.test(last) ? '' : last;
};

const describeParty = (r) => `${r.name || 'Unnamed'}${r.mobile ? ` (${r.mobile})` : ''}`;

/**
 * What can be restored, in an order where every record comes after the records it refers to.
 *  key(r, m)        business key; m(id) gives the destination ID a backup ID maps to ('' when not yet known)
 *  important(r, d)  why a record with the same key is still a different record (a conflict), or null
 *  parent(r)        the backup ID of the record this one belongs to (lines, payments, returns, ledgers)
 *  sameShopOnly     account data: only restored into the backup's own shop
 */
const SPECS = [
  { name: 'shopSettings', label: 'Shop settings', Model: ShopSettings, sameShopOnly: true, key: () => 'one', describe: (r) => r.shopName || 'Shop settings' },
  { name: 'shopDiscounts', label: 'Discount settings', Model: ShopDiscount, key: () => 'one', describe: () => 'Discount settings' },
  { name: 'userSubscriptions', label: 'Subscription', Model: UserSubscription, sameShopOnly: true, key: () => 'one', describe: (r) => r.planName || r.planCode || 'Subscription' },
  { name: 'subscriptionHistories', label: 'Subscription history', Model: SubscriptionHistory, sameShopOnly: true, describe: (r) => r.action || r.planName || 'History entry' },
  { name: 'paymentOrders', label: 'Payments to VEDIXA', Model: PaymentOrder, sameShopOnly: true, describe: (r) => r.razorpayOrderId || r.receipt || 'Payment order' },
  { name: 'supportTickets', label: 'Support tickets', Model: SupportTicket, sameShopOnly: true, key: (r) => (r.ticketId ? `t:${r.ticketId}` : null), describe: (r) => r.ticketId || r.subject || 'Ticket' },
  { name: 'pushSubscriptions', label: 'Browser push registrations', Model: PushSubscription, never: 'Browser push registrations belong to one device and are never restored.', describe: () => 'Device' },
  { name: 'companies', label: 'Companies', Model: Company, key: (r) => `n:${norm(r.name)}`, describe: (r) => r.name },
  { name: 'brands', label: 'Brands', Model: Brand, key: (r) => `n:${norm(r.name)}`, describe: (r) => r.name },
  { name: 'categories', label: 'Categories', Model: Category, key: (r) => `s:${r.slug || norm(r.name)}`, describe: (r) => r.name },
  { name: 'units', label: 'Units', Model: Unit, key: (r) => `n:${norm(r.name)}`, describe: (r) => r.name },
  {
    name: 'customers', label: 'Customers', Model: Customer, describe: describeParty,
    key: (r) => (mobile10(r.mobile) ? `m:${mobile10(r.mobile)}` : `n:${norm(r.name)}|${norm(r.village)}|${norm(r.address)}`),
    important: (r, d) => {
      if (mobile10(r.mobile)) {
        return norm(r.name) === norm(d.name) ? null : `Mobile ${r.mobile} belongs to "${d.name}" in the destination.`;
      }
      return norm(r.village) || norm(r.address) ? null : 'Same name, but no mobile number or address to confirm it is the same customer.';
    },
  },
  {
    name: 'suppliers', label: 'Suppliers', Model: Supplier, describe: describeParty,
    key: (r) => {
      if (mobile10(r.mobile)) return `m:${mobile10(r.mobile)}`;
      if (String(r.gstin || '').trim()) return `g:${String(r.gstin).trim().toUpperCase()}`;
      return `n:${norm(r.name)}`;
    },
    important: (r, d) => {
      const gstA = String(r.gstin || '').trim().toUpperCase();
      const gstB = String(d.gstin || '').trim().toUpperCase();
      if (gstA && gstB && gstA !== gstB) return `GSTIN differs (backup ${gstA}, destination ${gstB}).`;
      if (!mobile10(r.mobile) && !gstA) return 'Same name, but no mobile number or GSTIN to confirm it is the same supplier.';
      if (mobile10(r.mobile) && norm(r.name) !== norm(d.name) && norm(r.companyName || r.name) !== norm(d.companyName || d.name)) {
        return `Mobile ${r.mobile} belongs to "${d.name}" in the destination.`;
      }
      return null;
    },
  },
  {
    name: 'products', label: 'Products', Model: Product, describe: (r) => r.name,
    key: (r, m) => `p:${norm(r.name)}|${m(r.brandId)}|${m(r.defaultUnitId || r.unitId)}`,
    important: (r, d) => {
      if (r.gstRate !== undefined && d.gstRate !== undefined && Number(r.gstRate) !== Number(d.gstRate)) {
        return `GST rate differs (backup ${r.gstRate}%, destination ${d.gstRate}%).`;
      }
      if (r.hsnCode && d.hsnCode && String(r.hsnCode).trim() !== String(d.hsnCode).trim()) return `HSN code differs (backup ${r.hsnCode}, destination ${d.hsnCode}).`;
      return null;
    },
  },
  {
    name: 'purchases', label: 'Purchases', Model: Purchase,
    describe: (r) => `${r.purchaseNumber}${r.supplierInvoiceNumber ? ` (bill ${r.supplierInvoiceNumber})` : ''}`,
    key: (r) => `n:${r.purchaseNumber}`,
    important: (r, d, m) => {
      if (m(r.supplierId) !== sid(d.supplierId) || money(r.totalInvoiceAmount) !== money(d.totalInvoiceAmount) || istDay(r.purchaseDate) !== istDay(d.purchaseDate)) {
        return `Purchase number ${r.purchaseNumber} is already used for a different purchase in the destination.`;
      }
      return null;
    },
  },
  {
    name: 'productBatches', label: 'Stock batches', Model: ProductBatch, parent: (r) => r.purchaseId,
    describe: (r) => `${r.productName || 'Product'}, batch ${r.batchNumber || '-'}`,
    key: (r, m) => `b:${m(r.productId)}|${norm(r.batchNumber)}|${m(r.purchaseId)}`,
  },
  {
    name: 'purchaseItems', label: 'Purchase items', Model: PurchaseItem, parent: (r) => r.purchaseId,
    describe: (r) => `${r.productName || 'Item'} x ${r.quantity}`,
    key: (r, m) => `i:${m(r.purchaseId)}|${m(r.productId)}|${norm(r.batchNumber)}|${Number(r.quantity)}`,
  },
  {
    name: 'purchaseReturns', label: 'Purchase returns', Model: PurchaseReturn, parent: (r) => r.purchaseId,
    describe: (r) => r.returnNumber,
    key: (r) => `n:${r.returnNumber}`,
    important: (r, d, m) => (m(r.productId) !== sid(d.productId) || Number(r.quantity) !== Number(d.quantity)
      ? `Return number ${r.returnNumber} is already used for a different return in the destination.` : null),
  },
  {
    name: 'salesInvoices', label: 'Sales invoices', Model: SalesInvoice, describe: (r) => r.invoiceNumber,
    key: (r) => `n:${r.invoiceNumber}`,
    important: (r, d, m) => {
      if (money(r.totalAmount) !== money(d.totalAmount) || m(r.customerId) !== sid(d.customerId) || istDay(r.date) !== istDay(d.date)) {
        return `Invoice number ${r.invoiceNumber} is already used for a different bill in the destination.`;
      }
      return null;
    },
  },
  {
    name: 'salesReturns', label: 'Sales returns', Model: SalesReturn, parent: (r) => r.invoiceId, describe: (r) => r.creditNoteNumber,
    key: (r) => `n:${r.creditNoteNumber}`,
    important: (r, d, m) => (money(r.totalAmount) !== money(d.totalAmount) || m(r.invoiceId) !== sid(d.invoiceId)
      ? `Credit note ${r.creditNoteNumber} is already used for a different return in the destination.` : null),
  },
  {
    name: 'customerPayments', label: 'Customer payments', Model: CustomerPayment, parent: (r) => r.invoiceId,
    describe: (r) => `${r.refNo || 'Payment'}: ${r.customerName || ''} Rs ${r.amount}`,
    key: (r, m) => (String(r.refNo || '').trim() ? `r:${norm(r.refNo)}` : `a:${m(r.customer)}|${money(r.amount)}|${istDay(r.date)}`),
    important: (r, d, m) => (m(r.customer) !== sid(d.customer) || money(r.amount) !== money(d.amount)
      ? `Receipt ${r.refNo} is already used for a different payment in the destination.` : null),
  },
  {
    name: 'supplierLedgers', label: 'Supplier ledger', Model: SupplierLedger, parent: (r) => r.purchaseId || r.returnId,
    describe: (r) => `${r.transactionType} ${r.referenceNumber || ''}`.trim(),
    key: (r, m) => `l:${m(r.supplierId)}|${r.transactionType}|${norm(r.referenceNumber)}|${money(r.purchaseAmount)}|${money(r.paidAmount)}|${money(r.returnAmount)}|${money(r.refundAmount)}|${istDay(r.date)}`,
  },
  {
    name: 'stockLedgers', label: 'Stock ledger', Model: StockLedger, parent: (r) => r.referenceId,
    describe: (r) => `${r.transactionType} ${r.referenceNumber || ''} (${r.batchNumber || 'no batch'}, ${r.quantity})`,
    key: (r, m) => `k:${m(r.batchId)}|${m(r.productId)}|${r.transactionType}|${Number(r.quantity)}|${new Date(r.timestamp || r.createdAt || 0).getTime()}|${m(r.referenceId)}`,
  },
  { name: 'invoiceCounters', label: 'Number series', Model: InvoiceCounter, key: (r) => `c:${r.prefix}|${r.period}`, describe: (r) => `${r.prefix} ${r.period}` },
];
const SPEC_BY_NAME = Object.fromEntries(SPECS.map((s) => [s.name, s]));
export const SHOP_RESTORE_COLLECTIONS = SPECS.map(({ name, label }) => ({ name, label }));

/** Every embedded _id below the top level of a record. */
const embeddedIds = (value, out = [], top = true) => {
  if (Array.isArray(value)) { value.forEach((v) => embeddedIds(v, out, false)); return out; }
  if (value && typeof value === 'object' && !isOid(value) && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    if (!top && isOid(value._id)) out.push(value._id);
    for (const [k, v] of Object.entries(value)) if (k !== '_id') embeddedIds(v, out, false);
  }
  return out;
};

/** Every ObjectId a record refers to (its own and embedded _ids excluded), with the field it sits in. */
const referencesOf = (value, path = '', out = []) => {
  if (isOid(value)) { out.push([path, value]); return out; }
  if (Array.isArray(value)) { value.forEach((v) => referencesOf(v, path, out)); return out; }
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    for (const [k, v] of Object.entries(value)) if (k !== '_id') referencesOf(v, path ? `${path}.${k}` : k, out);
  }
  return out;
};

/** A copy with references swapped for their destination IDs. */
const relink = (value, map) => {
  if (isOid(value)) return map.get(String(value)) || value;
  if (Array.isArray(value)) return value.map((v) => relink(v, map));
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = relink(v, map);
    return out;
  }
  return value;
};

/** The backup's metadata, refused unless finished and (for checksummed backups) intact right now. */
const loadCheckedBackup = async (backupId) => {
  const backupConn = await getBackupDbConnection();
  const { MetadataModel } = getBackupModels(backupConn);
  const metadata = await MetadataModel.findOne({ backupId: String(backupId) }).lean();
  if (!metadata) throw new AppError('Backup not found.', HTTP_STATUS.NOT_FOUND);
  if (metadata.status !== 'COMPLETED') throw new AppError('This backup did not complete and cannot be restored.', BAD);
  if (metadata.verification?.status === 'FAILED') throw new AppError('This backup failed its integrity check and cannot be restored.', BAD);
  if ((metadata.formatVersion || 1) >= 2) {
    try {
      await verifyBackupData(backupConn, metadata);
    } catch (err) {
      throw new AppError(`${err.message}. Nothing was restored.`, BAD);
    }
  }
  return { backupConn, metadata };
};

/** The backup's records of one shop, for the collections that can be restored. */
const loadShopRecords = async (backupConn, metadata, sourceId) => {
  const wanted = new Set([...SPECS.map((s) => s.name), 'users']);
  const isMine = (colName, r) => wanted.has(colName) && sid(colName === 'users' ? r._id : r.userId) === sourceId;
  let records;
  if ((metadata.formatVersion || 1) >= 2) {
    records = await loadBackupRecordsWhere(backupConn, metadata.backupId, isMine);
  } else {
    const all = await loadBackupSnapshotData(backupConn, metadata.backupId);
    assertSnapshotMatchesStats(all, metadata.collectionStats);
    records = Object.fromEntries(Object.entries(all).map(([c, rs]) => [c, (rs || []).filter((r) => isMine(c, r))]));
  }
  // Very old backups stored IDs and dates as text
  for (const [colName, rs] of Object.entries(records)) {
    const Model = colName === 'users' ? User : SPEC_BY_NAME[colName]?.Model;
    if (Model && rs.some((r) => typeof r._id === 'string')) rs.forEach((r) => restoreTypes(Model.schema, r));
  }
  return records;
};

const SHOP_COLLECTIONS_FOR_LOOKUP = SPECS.map((s) => s.Model);

export const shopRestoreService = {
  /**
   * Compares one shop in a backup with a destination shop and decides, record by record, what a restore
   * would add. Reads only.
   */
  async buildPlan({ backupId, sourceShopId, destinationShopId }) {
    const { backupConn, metadata } = await loadCheckedBackup(backupId);
    const isShopBackup = metadata.scope === 'SHOP';
    const sourceId = sid(isShopBackup ? metadata.targetUserId : sourceShopId);
    if (isShopBackup && sourceShopId && sid(sourceShopId) !== sourceId) {
      throw new AppError('This backup holds another shop.', BAD);
    }
    if (!mongoose.isValidObjectId(sourceId)) throw new AppError('Choose which shop of the backup to restore.', BAD);
    const destination = await shopDirectoryService.get(destinationShopId);
    if (!destination) throw new AppError('Choose an existing destination shop.', BAD);
    const dstId = new ObjectId(destination.shopId);
    const sameShop = destination.shopId === sourceId;

    const records = await loadShopRecords(backupConn, metadata, sourceId);
    const sourceUser = records.users?.[0] || null;
    const recordCount = SPECS.reduce((n, s) => n + (records[s.name]?.length || 0), 0);
    if (!sourceUser && recordCount === 0) throw new AppError('This backup holds no data for that shop.', BAD);

    // backup ID -> destination ID, for every record that will exist in the destination
    const idMap = new Map([[sourceId, dstId]]);
    const m = (id) => (id ? sid(idMap.get(sid(id)) || '') : '');
    const decisions = new Map(); // backup record ID -> { spec, record, status, reason, destination }
    const embeddedOwner = new Map(); // embedded row ID -> owning record ID
    const rows = new Map(SPECS.map((s) => [s.name, []]));

    const decide = (spec, record, status, extra = {}) => {
      const d = { spec, record, status, ...extra };
      decisions.set(sid(record._id), d);
      rows.get(spec.name).push(d);
      for (const e of embeddedIds(record)) embeddedOwner.set(sid(e), sid(record._id));
      return d;
    };
    const newId = (oldId) => (sameShop ? oldId : new ObjectId());
    const markNew = (spec, record) => {
      idMap.set(sid(record._id), newId(record._id));
      for (const e of embeddedIds(record)) idMap.set(sid(e), newId(e));
      return decide(spec, record, 'NEW');
    };
    const markExisting = (spec, record, dest) => {
      idMap.set(sid(record._id), dest._id);
      // Rows inside an existing invoice or return are the same rows when they list the same products
      if (Array.isArray(record.items) && Array.isArray(dest.items) && record.items.length === dest.items.length
        && record.items.every((it, i) => m(it.productId) === sid(dest.items[i].productId))) {
        record.items.forEach((it, i) => { if (it._id && dest.items[i]._id) idMap.set(sid(it._id), dest.items[i]._id); });
      }
      return decide(spec, record, 'EXISTING', { destination: spec.describe(dest) });
    };

    // 1. Decide each record, collection by collection
    for (const spec of SPECS) {
      const backupRecords = records[spec.name] || [];
      if (!backupRecords.length) continue;
      if (spec.never) { backupRecords.forEach((r) => decide(spec, r, 'SKIPPED', { reason: spec.never })); continue; }
      if (spec.sameShopOnly && !sameShop) {
        backupRecords.forEach((r) => decide(spec, r, 'SKIPPED', { reason: "Account data of the backup's shop: never added to another shop." }));
        continue;
      }
      const destRecords = await spec.Model.collection.find({ userId: dstId }).toArray();
      const destById = new Map(destRecords.map((d) => [sid(d._id), d]));
      let destByKey = null;
      if (spec.key) {
        destByKey = new Map();
        for (const d of destRecords) {
          const k = spec.key(d, (id) => sid(id));
          if (k) destByKey.set(k, [...(destByKey.get(k) || []), d]);
        }
      }
      for (const r of backupRecords) {
        if (sameShop && destById.has(sid(r._id))) { markExisting(spec, r, destById.get(sid(r._id))); continue; }
        const matches = spec.key ? destByKey.get(spec.key(r, m)) || [] : [];
        if (matches.length > 1) {
          decide(spec, r, 'CONFLICT', { reason: `Matches ${matches.length} records in the destination; it is not clear which one is the same.`, destination: matches.slice(0, 3).map(spec.describe).join(', ') });
          continue;
        }
        if (matches.length === 1) {
          const why = spec.important?.(r, matches[0], m);
          if (why) decide(spec, r, 'CONFLICT', { reason: why, destination: spec.describe(matches[0]) });
          else markExisting(spec, r, matches[0]);
          continue;
        }
        const parentId = spec.parent?.(r);
        const parent = parentId ? decisions.get(sid(parentId)) : null;
        if (parent?.status === 'EXISTING') {
          decide(spec, r, 'SKIPPED', { reason: `Its ${parent.spec.label.toLowerCase().replace(/s$/, '')} ${parent.spec.describe(parent.record)} already exists in the destination, which keeps its own entries for it.` });
          continue;
        }
        markNew(spec, r);
      }
    }

    // 2. Supplier bills recorded twice under different purchase numbers
    const newPurchases = rows.get('purchases').filter((d) => d.status === 'NEW' && String(d.record.supplierInvoiceNumber || '').trim());
    if (newPurchases.length) {
      const destBills = await Purchase.collection.find({ userId: dstId, supplierInvoiceNumber: { $nin: [null, ''] } }, { projection: { supplierId: 1, supplierInvoiceNumber: 1, purchaseNumber: 1 } }).toArray();
      const billKey = (supplier, bill) => `${supplier}|${norm(bill)}`;
      const byBill = new Map(destBills.map((p) => [billKey(sid(p.supplierId), p.supplierInvoiceNumber), p]));
      for (const d of newPurchases) {
        const hit = byBill.get(billKey(m(d.record.supplierId), d.record.supplierInvoiceNumber));
        if (hit) Object.assign(d, { status: 'CONFLICT', reason: `Supplier bill ${d.record.supplierInvoiceNumber} is already recorded in the destination as purchase ${hit.purchaseNumber}.`, destination: hit.purchaseNumber });
      }
    }

    // 3. Purchase return numbers are unique across all shops: a number taken elsewhere gets the destination's code
    const renumbered = [];
    for (const d of rows.get('purchaseReturns').filter((x) => x.status === 'NEW')) {
      if (!(await PurchaseReturn.collection.countDocuments({ returnNumber: d.record.returnNumber }, { limit: 1 }))) continue;
      const alt = `${d.record.returnNumber}-${destination.shopId.slice(-4).toUpperCase()}`;
      if (await PurchaseReturn.collection.countDocuments({ returnNumber: alt }, { limit: 1 })) {
        Object.assign(d, { status: 'CONFLICT', reason: `Return number ${d.record.returnNumber} is already used by another shop.` });
      } else {
        d.renumberTo = alt;
        renumbered.push({ from: d.record.returnNumber, to: alt });
      }
    }

    // 3b. Anything else a unique index would refuse becomes a conflict now, instead of failing the restore later
    const matchesPartial = (doc, partial) => !partial || Object.entries(partial).every(([k, v]) => (v && typeof v === 'object' ? true : doc[k] === v));
    for (const spec of SPECS) {
      const fresh = rows.get(spec.name).filter((d) => d.status === 'NEW');
      if (!fresh.length) continue;
      const valueOf = (d, k) => (k === 'userId' ? dstId : k === 'returnNumber' && d.renumberTo ? d.renumberTo : d.record[k]);
      for (const [keySpec, options] of spec.Model.schema.indexes()) {
        if (!options?.unique) continue;
        const keys = Object.keys(keySpec);
        const partial = options.partialFilterExpression || null;
        const candidates = fresh.filter((d) => d.status === 'NEW' && matchesPartial(d.record, partial)
          && keys.every((k) => { const v = valueOf(d, k); return v !== undefined && v !== null && v !== '' && (k === 'userId' || !isOid(v)); }));
        for (let i = 0; i < candidates.length; i += INSERT_BATCH) {
          const part = candidates.slice(i, i + INSERT_BATCH);
          const found = await spec.Model.collection.find(
            { $or: part.map((d) => Object.fromEntries(keys.map((k) => [k, valueOf(d, k)]))), ...(partial || {}) },
            { projection: Object.fromEntries(keys.map((k) => [k, 1])) }
          ).toArray();
          const taken = new Set(found.map((f) => keys.map((k) => sid(f[k])).join('|')));
          const shown = keys.filter((k) => k !== 'userId').join(' + ');
          for (const d of part) {
            if (!taken.has(keys.map((k) => sid(valueOf(d, k))).join('|'))) continue;
            Object.assign(d, { status: 'CONFLICT', reason: `The same ${shown} is already used ${keys.includes('userId') ? 'in the destination' : 'in the system'}.` });
          }
        }
      }
    }

    // 4. References that point outside this shop's backup: allowed only to the destination itself or to admins
    const external = new Set();
    for (const d of decisions.values()) {
      for (const [, id] of referencesOf(d.record)) {
        const key = sid(id);
        if (!idMap.has(key) && !decisions.has(key) && !embeddedOwner.has(key)) external.add(key);
      }
    }
    const externalVerdict = new Map(); // id -> 'OK' | reason
    let danglingCount = 0;
    if (external.size) {
      const ids = [...external].map((x) => new ObjectId(x));
      const merchants = new Set((await User.find({ _id: { $in: ids }, ...getMerchantUserFilter() }, '_id').lean()).map((u) => sid(u._id)));
      const admins = new Set((await User.find({ _id: { $in: ids } }, '_id').lean()).map((u) => sid(u._id)).filter((x) => !merchants.has(x)));
      const owned = new Map();
      for (const Model of SHOP_COLLECTIONS_FOR_LOOKUP) {
        for (const doc of await Model.collection.find({ _id: { $in: ids } }, { projection: { userId: 1 } }).toArray()) owned.set(sid(doc._id), sid(doc.userId));
      }
      for (const id of external) {
        if (merchants.has(id)) externalVerdict.set(id, id === destination.shopId ? 'OK' : "refers to another shop's account");
        else if (admins.has(id)) externalVerdict.set(id, 'OK');
        else if (owned.has(id)) externalVerdict.set(id, owned.get(id) === destination.shopId ? 'OK' : "refers to another shop's data");
        else { externalVerdict.set(id, 'OK'); danglingCount += 1; }
      }
    }

    // 5. Every reference of an added record must lead to a record that will be in the destination; repeat
    // until nothing changes, because a record that cannot be added blocks the records that refer to it
    const blockedReason = (key) => {
      const target = decisions.get(key) || decisions.get(embeddedOwner.get(key));
      if (target && (target.status === 'NEW' || target.status === 'EXISTING') && idMap.has(key)) return null;
      if (target) {
        const what = `${target.spec.label.toLowerCase()} "${target.spec.describe(target.record)}"`;
        if (target.status === 'NEW' || target.status === 'EXISTING') return `refers to a line of ${what} that is not in the destination`;
        return `refers to ${what}, which is ${target.status === 'CONFLICT' ? 'a conflict' : target.status === 'UNRESOLVED' ? 'unresolved' : 'not added'}`;
      }
      const verdict = externalVerdict.get(key);
      return verdict && verdict !== 'OK' ? verdict : null;
    };
    const unblock = (d) => {
      idMap.delete(sid(d.record._id));
      for (const e of embeddedIds(d.record)) idMap.delete(sid(e));
    };
    const resolveReferences = () => {
      for (let changed = true; changed;) {
        changed = false;
        for (const spec of SPECS) {
          for (const d of rows.get(spec.name)) {
            if (d.status !== 'NEW') continue;
            for (const [field, id] of referencesOf(d.record)) {
              if (field === 'userId') continue;
              const why = blockedReason(sid(id));
              if (!why) continue;
              Object.assign(d, { status: 'UNRESOLVED', reason: `${field} ${why}.` });
              unblock(d);
              changed = true;
              break;
            }
          }
        }
      }
    };
    for (const d of decisions.values()) if (d.status === 'CONFLICT' || d.status === 'SKIPPED') unblock(d);
    resolveReferences();

    // 6. Stock: added movements change existing batches; movements left out are taken out of added batches.
    // A batch may never go below zero: the records behind such movements become conflicts.
    const stockMove = (r) => (Number(r.currentStock) || 0) - (Number(r.previousStock) || 0);
    let batchChanges = [];
    const newBatchStock = new Map();
    for (let round = 0; round < 10; round += 1) {
      const existingDelta = new Map();
      newBatchStock.clear();
      for (const d of rows.get('productBatches')) if (d.status === 'NEW') newBatchStock.set(sid(d.record._id), Number(d.record.currentStock) || 0);
      for (const d of rows.get('stockLedgers')) {
        const batchKey = sid(d.record.batchId);
        if (!batchKey) continue;
        const batch = decisions.get(batchKey);
        if (d.status === 'NEW' && batch?.status === 'EXISTING') {
          const destBatch = sid(idMap.get(batchKey));
          existingDelta.set(destBatch, (existingDelta.get(destBatch) || 0) + stockMove(d.record));
        } else if (d.status !== 'NEW' && d.status !== 'EXISTING' && newBatchStock.has(batchKey)) {
          newBatchStock.set(batchKey, newBatchStock.get(batchKey) - stockMove(d.record));
        }
      }
      batchChanges = [];
      if (existingDelta.size) {
        const batchIds = [...existingDelta.keys()].map((x) => new ObjectId(x));
        const live = await ProductBatch.collection.find({ _id: { $in: batchIds } }, { projection: { currentStock: 1, batchNumber: 1, productName: 1 } }).toArray();
        // In the backup's own shop a lost movement may still be counted in the batch (only the record was lost).
        // Each movement stores the batch's stock after it: when the batch already holds what the latest
        // movement (kept or restored) says, the restored movements are already included and change nothing.
        const latestBalance = new Map();
        if (sameShop) {
          const consider = (batchKey, row) => {
            const at = new Date(row.timestamp || row.createdAt || 0).getTime();
            const best = latestBalance.get(batchKey);
            if (!best || at > best.at || (at === best.at && sid(row._id) > best.id)) latestBalance.set(batchKey, { at, id: sid(row._id), stock: Number(row.currentStock) });
          };
          const liveRows = await StockLedger.collection.find({ userId: dstId, batchId: { $in: batchIds } }, { projection: { batchId: 1, timestamp: 1, createdAt: 1, currentStock: 1 } }).toArray();
          liveRows.forEach((row) => consider(sid(row.batchId), row));
          rows.get('stockLedgers').filter((d) => d.status === 'NEW').forEach((d) => consider(sid(idMap.get(sid(d.record.batchId))), d.record));
        }
        for (const b of live) {
          const delta = existingDelta.get(sid(b._id));
          const stock = Number(b.currentStock) || 0;
          if (!delta || (sameShop && latestBalance.get(sid(b._id))?.stock === stock)) continue;
          batchChanges.push({ batchId: b._id, label: `${b.productName || 'Product'}, batch ${b.batchNumber || '-'}`, before: stock, after: stock + delta, delta });
        }
      }
      const negative = new Set(batchChanges.filter((c) => c.after < 0).map((c) => sid(c.batchId)));
      if (!negative.size) break;
      let blocked = 0;
      for (const d of rows.get('stockLedgers')) {
        if (d.status !== 'NEW' || !negative.has(sid(idMap.get(sid(d.record.batchId))))) continue;
        const parent = decisions.get(sid(d.record.referenceId)) || d;
        if (parent.status !== 'NEW') continue;
        Object.assign(parent, { status: 'CONFLICT', reason: 'Adding it would take the stock of an existing batch below zero.' });
        unblock(parent);
        blocked += 1;
      }
      if (!blocked) break;
      resolveReferences();
    }
    const newBatchStockFix = [...newBatchStock].filter(([id, stock]) => {
      const d = decisions.get(id);
      return d.status === 'NEW' && stock !== (Number(d.record.currentStock) || 0);
    }).map(([id, stock]) => ({ id, stock: Math.max(0, stock) }));

    // 7. Number series: never hand out a number again that an added invoice already uses
    const counterRaises = [];
    for (const d of rows.get('invoiceCounters')) {
      if (d.status !== 'EXISTING') continue;
      const live = await InvoiceCounter.collection.findOne({ _id: idMap.get(sid(d.record._id)) });
      if (live && Number(d.record.seq) > Number(live.seq)) {
        counterRaises.push({ _id: live._id, label: `${live.prefix} ${live.period}`, from: Number(live.seq), to: Number(d.record.seq) });
      }
    }

    // 8. The documents to insert
    const inserts = SPECS.map((spec) => ({
      spec,
      docs: rows.get(spec.name).filter((d) => d.status === 'NEW').map((d) => {
        const doc = relink(d.record, idMap);
        doc._id = idMap.get(sid(d.record._id));
        doc.userId = dstId;
        if (d.renumberTo) doc.returnNumber = d.renumberTo;
        return doc;
      }),
    }));
    const fixById = new Map(newBatchStockFix.map((f) => [sid(idMap.get(f.id)), f.stock]));
    for (const doc of inserts.find((x) => x.spec.name === 'productBatches').docs) {
      if (fixById.has(sid(doc._id))) doc.currentStock = fixById.get(sid(doc._id));
    }

    const collections = SPECS.map((spec) => {
      const list = rows.get(spec.name);
      const count = (status) => list.filter((d) => d.status === status).length;
      return {
        collection: spec.name, label: spec.label, totalInBackup: list.length,
        existing: count('EXISTING'), toAdd: count('NEW'), conflicts: count('CONFLICT'), unresolved: count('UNRESOLVED'), skipped: count('SKIPPED'),
      };
    }).filter((c) => c.totalInBackup > 0);
    const detail = (status) => {
      const all = [...decisions.values()].filter((d) => d.status === status);
      return {
        total: all.length,
        items: all.slice(0, DETAIL_LIMIT).map((d) => ({ collection: d.spec.name, label: d.spec.label, record: String(d.spec.describe(d.record) ?? ''), reason: d.reason || '', destination: d.destination || '' })),
      };
    };
    const skippedReasons = {};
    for (const d of decisions.values()) {
      if (d.status !== 'SKIPPED') continue;
      const key = `${d.spec.label}: ${d.spec.never || (d.spec.sameShopOnly && !sameShop ? "account data of the backup's shop, never added to another shop" : 'belongs to a record that already exists in the destination')}`;
      skippedReasons[key] = (skippedReasons[key] || 0) + 1;
    }
    const sum = (k) => collections.reduce((n, c) => n + c[k], 0);
    const totals = { inBackup: sum('totalInBackup'), existing: sum('existing'), toAdd: sum('toAdd'), conflicts: sum('conflicts'), unresolved: sum('unresolved'), skipped: sum('skipped') };

    // Fingerprint of the decisions, so execution can refuse when the destination changed after the preview
    const planHash = crypto.createHash('sha256').update(JSON.stringify({
      d: [...decisions.entries()].map(([k, d]) => [k, d.status]).sort(),
      b: batchChanges.map((c) => [sid(c.batchId), c.before, c.after]),
      c: counterRaises.map((c) => [sid(c._id), c.from, c.to]),
    })).digest('hex');

    return {
      metadata, destination, sameShop, sourceId,
      source: { shopId: sourceId, ownerName: sourceUser?.ownerName || '', mobile: sourceUser?.mobile || '', label: metadata.targetShopName || sourceUser?.ownerName || sourceId },
      inserts, batchChanges, counterRaises, renumbered, newBatchStockFix, danglingCount,
      collections, totals, conflicts: detail('CONFLICT'), unresolved: detail('UNRESOLVED'), skippedReasons, planHash,
    };
  },

  /** The comparison shown before a restore. Reads only. */
  async preview({ backupId, sourceShopId, destinationShopId }) {
    const p = await this.buildPlan({ backupId, sourceShopId, destinationShopId });
    return this.publicPlan(p);
  },

  publicPlan(p) {
    return {
      backupId: p.metadata.backupId,
      backupCreatedAt: p.metadata.createdAt,
      backupScope: p.metadata.scope === 'SHOP' ? 'SHOP' : 'FULL',
      source: p.source,
      destination: p.destination,
      sameShop: p.sameShop,
      totals: p.totals,
      collections: p.collections,
      conflicts: p.conflicts,
      unresolved: p.unresolved,
      skippedReasons: Object.entries(p.skippedReasons).map(([reason, count]) => ({ reason, count })),
      adjustments: {
        batchStock: p.batchChanges.map(({ label, before, after }) => ({ label, before, after })),
        addedBatchStockCorrected: p.newBatchStockFix.length,
        numberSeriesRaised: p.counterRaises.map(({ label, from, to }) => ({ label, from, to })),
        renumberedReturns: p.renumbered,
        referencesAlreadyMissing: p.danglingCount,
      },
      canRestore: p.totals.toAdd > 0,
      confirmationText: RESTORE_CONFIRMATION,
      planHash: p.planHash,
    };
  },

  /**
   * Adds the missing records. Refused unless confirmed, and unless the plan is still exactly the one the
   * admin saw. A shop backup of the destination is taken first. Nothing existing is overwritten.
   */
  async execute({ backupId, sourceShopId, destinationShopId, confirmationText, planHash }, adminUser, req = null) {
    if (confirmationText !== RESTORE_CONFIRMATION) throw new AppError(`Type ${RESTORE_CONFIRMATION} to confirm the restore.`, BAD);
    if (!planHash) throw new AppError('Review the restore preview first.', BAD);
    const now = new Date();
    const restoreId = `RESTORE-${now.toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const backupConn = await getBackupDbConnection();
    const RestoreHistoryModel = getRestoreHistoryModel(backupConn);
    let history = null;

    const lock = await acquireJobLock(RESTORE_LOCK, restoreId, {
      onHeartbeat: async (at) => { if (history) await RestoreHistoryModel.updateOne({ restoreId }, { $set: { heartbeatAt: at } }); },
    });
    if (!lock) throw new AppError('A restore or shop copy is already running. Try again when it has finished.', HTTP_STATUS.CONFLICT);
    const audit = (action, details) => logAdminAuditAction({
      adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
      action, targetType: 'RESTORE', targetId: restoreId, targetName: restoreId, details, req,
    });

    let safetyBackupId = '';
    try {
      const plan = await this.buildPlan({ backupId, sourceShopId, destinationShopId });
      if (plan.planHash !== planHash) {
        throw new AppError('The destination or the backup changed after the preview. Run the preview again and check it.', HTTP_STATUS.CONFLICT);
      }
      if (!plan.totals.toAdd) throw new AppError('The destination already has everything this backup holds. Nothing to add.', BAD);

      // Recovery point: the destination exactly as it is before anything is added
      const safety = await backupService.createShopBackup({ shopId: plan.destination.shopId, adminUser, req, restoreLockJobId: restoreId });
      safetyBackupId = safety?.backupId || '';
      lock.assertHeld();

      history = await RestoreHistoryModel.create({
        restoreId,
        mode: 'SHOP_MERGE',
        sourceBackupId: plan.metadata.backupId,
        safetyBackupId,
        sourceUserId: plan.sourceId,
        sourceUserName: plan.source.label,
        targetUserId: plan.destination.shopId,
        targetUserName: plan.destination.label,
        targetUserMobile: plan.destination.mobile,
        status: 'IN_PROGRESS',
        startedAt: now,
        createdByAdminId: String(adminUser._id),
        createdByAdminName: adminUser.ownerName || 'Admin',
      });

      const dstId = new ObjectId(plan.destination.shopId);
      const undo = [];
      const writeAll = async (session) => {
        const opt = session ? { session } : {};
        for (const { spec, docs } of plan.inserts) {
          for (let i = 0; i < docs.length; i += INSERT_BATCH) {
            lock.assertHeld();
            const batch = docs.slice(i, i + INSERT_BATCH);
            if (!session) undo.push(() => spec.Model.collection.deleteMany({ _id: { $in: batch.map((d) => d._id) }, userId: dstId }));
            await spec.Model.collection.insertMany(batch, { ordered: true, ...opt });
          }
        }
        for (const c of plan.batchChanges) {
          if (!session) undo.push(() => ProductBatch.collection.updateOne({ _id: c.batchId, userId: dstId }, { $inc: { currentStock: -c.delta } }));
          await ProductBatch.collection.updateOne({ _id: c.batchId, userId: dstId }, { $inc: { currentStock: c.delta } }, opt);
        }
        for (const c of plan.counterRaises) {
          await InvoiceCounter.collection.updateOne({ _id: c._id, userId: dstId }, { $max: { seq: c.to } }, opt);
        }
        // Product stock totals follow their batches
        const productIds = new Set([
          ...plan.inserts.find((x) => x.spec.name === 'productBatches').docs.map((b) => sid(b.productId)),
          ...(await ProductBatch.collection.find({ _id: { $in: plan.batchChanges.map((c) => c.batchId) } }, { projection: { productId: 1 }, ...opt }).toArray()).map((b) => sid(b.productId)),
        ].filter(Boolean));
        for (const productId of productIds) {
          const pid = new ObjectId(productId);
          const batches = await ProductBatch.collection.find({ userId: dstId, productId: pid }, { projection: { currentStock: 1, isActive: 1, isDeleted: 1 }, ...opt }).toArray();
          const totalStock = batches.filter((b) => b.isDeleted !== true && b.isActive !== false).reduce((s, b) => s + Math.max(0, Number(b.currentStock) || 0), 0);
          const before = await Product.collection.findOne({ _id: pid, userId: dstId }, { projection: { totalStock: 1 }, ...opt });
          if (!before) continue;
          if (!session) undo.push(() => Product.collection.updateOne({ _id: pid, userId: dstId }, { $set: { totalStock: before.totalStock } }));
          await Product.collection.updateOne({ _id: pid, userId: dstId }, { $set: { totalStock } }, opt);
        }
      };

      let usedTransaction = false;
      if (plan.totals.toAdd <= TRANSACTION_LIMIT) {
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(() => writeAll(session));
          usedTransaction = true;
        } catch (err) {
          if (!isTransactionUnsupportedError(err)) throw err;
        } finally {
          await session.endSession();
        }
      }
      if (!usedTransaction) {
        try {
          await writeAll(null);
        } catch (err) {
          for (const step of undo.reverse()) await step().catch(() => {});
          throw err;
        }
      }

      // Balances are recalculated by the app's own calculators, from the records now in the destination
      const added = (name) => plan.inserts.find((x) => x.spec.name === name).docs;
      const customers = new Set([...added('customers').map((d) => sid(d._id)), ...added('salesInvoices').map((d) => sid(d.customerId)), ...added('customerPayments').map((d) => sid(d.customer)), ...added('salesReturns').map((d) => sid(d.customerId))].filter(Boolean));
      const suppliers = new Set([...added('suppliers').map((d) => sid(d._id)), ...added('purchases').map((d) => sid(d.supplierId)), ...added('supplierLedgers').map((d) => sid(d.supplierId)), ...added('purchaseReturns').map((d) => sid(d.supplierId))].filter(Boolean));
      const problems = [];
      for (const id of customers) await customerService.calculateCustomerBalance(id, plan.destination.shopId).catch((e) => problems.push(`customer balance ${id}: ${e.message}`));
      for (const id of suppliers) await supplierService.calculateSupplierBalance(id, plan.destination.shopId).catch((e) => problems.push(`supplier balance ${id}: ${e.message}`));
      await Promise.allSettled([
        invalidateShopSettingsCache(plan.destination.shopId),
        invalidateShopDiscountCache(plan.destination.shopId),
        subscriptionService.invalidateSubscriptionCache(plan.destination.shopId),
      ]);

      const collectionResults = plan.collections.map((c) => ({
        collectionName: c.collection, label: c.label, missingCount: c.toAdd, restoredCount: c.toAdd,
        existingCount: c.existing, conflictCount: c.conflicts, unresolvedCount: c.unresolved, skippedCount: c.skipped, failedCount: 0,
      }));
      Object.assign(history, {
        status: problems.length ? 'PARTIAL' : 'COMPLETED',
        completedAt: new Date(),
        usedTransaction,
        errorMessage: problems.length ? `Records were added, but some balances could not be recalculated: ${problems.join(' | ')}`.slice(0, 5000) : '',
        summary: {
          totalAnalyzed: plan.totals.inBackup, totalMissing: plan.totals.toAdd, totalRestored: plan.totals.toAdd,
          totalExisting: plan.totals.existing, totalConflicts: plan.totals.conflicts, totalUnresolved: plan.totals.unresolved,
          totalSkipped: plan.totals.skipped + plan.totals.conflicts + plan.totals.unresolved, totalFailed: 0,
        },
        collectionResults,
      });
      await history.save();
      await audit('SHOP_RESTORE_COMPLETED', `Added ${plan.totals.toAdd} missing records to ${plan.destination.label} from backup ${plan.metadata.backupId} (${plan.source.label}). Already present: ${plan.totals.existing}; conflicts skipped: ${plan.totals.conflicts}; unresolved skipped: ${plan.totals.unresolved}. Safety backup ${safetyBackupId}.`);

      return {
        restoreId, status: history.status, safetyBackupId, usedTransaction, sourceBackupId: plan.metadata.backupId,
        source: plan.source, destination: plan.destination, totals: plan.totals, collections: plan.collections,
        conflicts: plan.conflicts, unresolved: plan.unresolved,
        adjustments: this.publicPlan(plan).adjustments,
        balancesRecalculated: { customers: customers.size, suppliers: suppliers.size },
        warning: history.errorMessage,
      };
    } catch (err) {
      if (history) {
        await RestoreHistoryModel.updateOne({ restoreId }, { $set: { status: 'FAILED', completedAt: new Date(), errorMessage: err instanceof AppError ? err.message : 'The restore failed; nothing was kept.' } }).catch(() => {});
      }
      await audit('SHOP_RESTORE_FAILED', `Shop restore ${restoreId} from backup ${backupId} failed: ${err instanceof AppError ? err.message : 'internal error'}. Nothing was kept. Safety backup ${safetyBackupId || 'not created'}.`).catch(() => {});
      if (!(err instanceof AppError)) logger.error(`[shop-restore] ${restoreId} failed: ${err.message}`);
      throw err instanceof AppError ? err : new AppError('The restore failed and nothing was kept. Check System Health for details.', HTTP_STATUS.CONFLICT);
    } finally {
      await lock.release();
    }
  },
};

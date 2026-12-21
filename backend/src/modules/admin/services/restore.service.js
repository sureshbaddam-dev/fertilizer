import crypto from 'crypto';
import mongoose from 'mongoose';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { getRestoreHistoryModel } from '../models/restoreAtlas.model.js';
import { assertSnapshotMatchesStats, backupService, loadBackupSnapshotData, verifyBackupData } from './backup.service.js';
import { acquireJobLock, RESTORE_LOCK } from './backupJobLock.service.js';
import { logAdminAuditAction } from './admin.service.js';

// Live Production Models from Main DB (READ-ONLY FOR COMPARISON, INSERT-ONLY FOR RESTORE)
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
import { InvoiceCounter } from '../../sales/models/invoiceCounter.model.js';
import { SalesReturn } from '../../sales/models/salesReturn.model.js';
import { UserSubscription } from '../../subscription/userSubscription.model.js';
import { SubscriptionPlan } from '../../subscription/subscriptionPlan.model.js';
import { Coupon } from '../../subscription/coupon.model.js';
import { PaymentOrder } from '../../subscription/paymentOrder.model.js';
import { DemoRequest } from '../../subscription/demoRequest.model.js';
import { SupportTicket } from '../../support/supportTicket.model.js';
import { PushSubscription } from '../../notifications/models/pushSubscription.model.js';
import { SystemSetting } from '../models/systemSetting.model.js';
import { SubscriptionSettings } from '../models/subscriptionSettings.model.js';
import { SubscriptionHistory } from '../models/subscriptionHistory.model.js';
import { customerService } from '../../customers/services/customer.service.js';
import { supplierService } from '../../suppliers/services/supplier.service.js';
import { subscriptionService } from '../../subscription/subscription.service.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { withOptionalTransaction } from '../../../utils/transaction.utils.js';
import { calculateInvoicePaymentStatus } from '../../../utils/pricingUtils.js';
import { invalidateShopSettingsCache, invalidateShopDiscountCache } from '../../../utils/shopSettingsCache.utils.js';

const MODEL_MAP = {
  users: User,
  shopSettings: ShopSettings,
  shopDiscounts: ShopDiscount,
  brands: Brand,
  categories: Category,
  companies: Company,
  units: Unit,
  customers: Customer,
  customerPayments: CustomerPayment,
  suppliers: Supplier,
  supplierLedgers: SupplierLedger,
  products: Product,
  productBatches: ProductBatch,
  purchases: Purchase,
  purchaseItems: PurchaseItem,
  purchaseReturns: PurchaseReturn,
  stockLedgers: StockLedger,
  salesInvoices: SalesInvoice,
  salesReturns: SalesReturn,
  invoiceCounters: InvoiceCounter,
  userSubscriptions: UserSubscription,
  subscriptionPlans: SubscriptionPlan,
  subscriptionSettings: SubscriptionSettings,
  subscriptionHistories: SubscriptionHistory,
  coupons: Coupon,
  paymentOrders: PaymentOrder,
  demoRequests: DemoRequest,
  supportTickets: SupportTicket,
  pushSubscriptions: PushSubscription,
  systemSettings: SystemSetting,
};

// Collections that belong to the platform rather than a single tenant user
const GLOBAL_COLLECTIONS = new Set([
  'subscriptionPlans',
  'subscriptionSettings',
  'coupons',
  'demoRequests',
  'systemSettings',
]);

// Dependency Execution Order for Restoration
const DEPENDENCY_ORDER = [
  'users',
  'shopSettings',
  'shopDiscounts',
  'brands',
  'categories',
  'companies',
  'units',
  'customers',
  'suppliers',
  'products',
  'purchases',
  'productBatches',
  'purchaseItems',
  'purchaseReturns',
  'salesInvoices',
  'salesReturns',
  'customerPayments',
  'supplierLedgers',
  'stockLedgers',
  'invoiceCounters',
  'subscriptionPlans',
  'subscriptionSettings',
  'coupons',
  'paymentOrders',
  'userSubscriptions',
  'subscriptionHistories',
  'demoRequests',
  'supportTickets',
  'pushSubscriptions',
  'systemSettings',
];

// Records with exactly one live copy per key. A live copy is always kept as it is.
const SINGLETON_KEYS = {
  shopSettings: (r) => r.userId,
  shopDiscounts: (r) => r.userId,
  invoiceCounters: (r) => `${r.userId}_${r.prefix}_${r.period}`,
  userSubscriptions: (r) => r.userId,
  subscriptionPlans: (r) => r.code,
  subscriptionSettings: () => 'ONLY_ONE',
  coupons: (r) => r.code,
  pushSubscriptions: (r) => r.endpoint,
  systemSettings: (r) => r.key,
};

// Deactivating these changes nothing but the flags, so switching the flags back is a complete undo.
// Deleted purchases, cancelled invoices and used-up batches also changed stock or balances: they are
// left alone here and have their own restore actions inside the shop.
const REACTIVATABLE_COLLECTIONS = new Set(['brands', 'categories', 'companies', 'units', 'products', 'suppliers']);

const GLOBAL_GROUP = 'GLOBAL';
const INSERT_BATCH_SIZE = 500;
// A MongoDB transaction may last 60 seconds; larger shops use the undo list instead
const MAX_TRANSACTION_RECORDS = 20000;

const COLLECTION_BY_MODEL = Object.fromEntries(
  Object.entries(MODEL_MAP).map(([colName, Model]) => [Model.modelName, colName])
);

/** Lists [path, collection] for every reference declared in a schema, including those inside arrays. */
const listReferences = (schema, prefix = []) => {
  const refs = [];
  schema.eachPath((name, type) => {
    const path = [...prefix, ...name.split('.')];
    if (type.schema) refs.push(...listReferences(type.schema, path));
    else if (MODEL_MAP[COLLECTION_BY_MODEL[type.options?.ref]]) refs.push([path, COLLECTION_BY_MODEL[type.options.ref]]);
  });
  return refs;
};
const REFERENCES = Object.fromEntries(
  Object.entries(MODEL_MAP).map(([colName, Model]) => [colName, listReferences(Model.schema)])
);

const readPath = (value, path) => {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap((v) => readPath(v, path));
  return path.length === 0 ? [value] : readPath(value[path[0]], path.slice(1));
};

/**
 * The schema type of an array's elements. Mongoose 9 names it `embeddedSchemaType` (Mongoose 8 also had
 * `caster`). Refuses rather than guessing, so IDs can never be restored as text without anyone noticing.
 */
export const arrayElementType = (type) => {
  const element = type.embeddedSchemaType ?? type.caster;
  if (!element) throw new Error(`Restore cannot tell what the array "${type.path}" holds`);
  return element;
};

/** One value converted back to the schema's ObjectId or Date, also inside (nested) arrays. */
const castBack = (type, value) => {
  if (value === null || value === undefined) return value;
  if (type.instance === 'ObjectId' || type.instance === 'Date') return type.cast(value);
  if (type.instance === 'Array' && Array.isArray(value)) {
    const element = arrayElementType(type);
    return value.map((v) => castBack(element, v));
  }
  return value;
};

/** Turns text back into ObjectId and Date where the schema says so; every other value stays untouched. */
export const restoreTypes = (schema, doc) => {
  schema.eachPath((name, type) => {
    const path = name.split('.');
    const key = path.pop();
    const parent = path.reduce((value, part) => value?.[part], doc);
    const value = parent?.[key];
    if (value === null || value === undefined) return;
    if (type.schema) {
      [].concat(value).forEach((child) => child && restoreTypes(type.schema, child));
    } else {
      parent[key] = castBack(type, value);
    }
  });
  return doc;
};

const idSet = (records) => new Set((records || []).map((r) => String(r._id)));

const assertTarget = (targetUserId) => {
  if (targetUserId !== 'ALL' && !mongoose.isValidObjectId(targetUserId)) {
    throw new AppError('Select a valid user account to restore.', HTTP_STATUS.BAD_REQUEST);
  }
};

/** Refuses backups that did not finish or whose content no longer matches what was recorded. */
const loadVerifiedSnapshot = async (backupId) => {
  const backupConn = await getBackupDbConnection();
  const { MetadataModel } = getBackupModels(backupConn);
  const metadata = await MetadataModel.findOne({ backupId: String(backupId) }).lean();
  if (!metadata) {
    throw new AppError(`Backup snapshot ${backupId} not found`, HTTP_STATUS.NOT_FOUND);
  }
  if (metadata.status !== 'COMPLETED') {
    throw new AppError(`Backup ${backupId} did not complete and cannot be restored.`, HTTP_STATUS.BAD_REQUEST);
  }
  if (metadata.verification?.status === 'FAILED') {
    throw new AppError(`Backup ${backupId} failed its integrity check and cannot be restored.`, HTTP_STATUS.BAD_REQUEST);
  }
  // Checksummed backups are checked in full before anything is compared or written
  if ((metadata.formatVersion || 1) >= 2) {
    try {
      await verifyBackupData(backupConn, metadata);
    } catch (err) {
      throw new AppError(`${err.message}. Nothing was restored.`, HTTP_STATUS.BAD_REQUEST);
    }
  }
  const snapshotData = await loadBackupSnapshotData(backupConn, metadata.backupId);
  assertSnapshotMatchesStats(snapshotData, metadata.collectionStats);

  // Large backups made before typed chunks stored IDs and dates as plain text
  for (const [colName, records] of Object.entries(snapshotData)) {
    if (MODEL_MAP[colName] && records.some((r) => typeof r._id === 'string')) {
      records.forEach((r) => restoreTypes(MODEL_MAP[colName].schema, r));
    }
  }
  return { metadata, snapshotData };
};

/** Compares the backup with the live data. Reads only. */
const buildRestorePlan = async ({ backupId, targetUserId }) => {
  const { metadata, snapshotData } = await loadVerifiedSnapshot(backupId);
  const isAll = targetUserId === 'ALL';
  // A shop backup holds one shop only: it can restore that shop, never another one
  if (metadata.scope === 'SHOP' && !isAll && String(targetUserId) !== String(metadata.targetUserId)) {
    throw new AppError('This backup holds another shop. Choose that shop, or a full backup.', HTTP_STATUS.BAD_REQUEST);
  }
  const collections = {};

  for (const colName of DEPENDENCY_ORDER) {
    if (!isAll && GLOBAL_COLLECTIONS.has(colName)) continue;

    const ownerOf = (r) => String((colName === 'users' ? r._id : r.userId) || '');
    const records = (snapshotData[colName] || []).filter((r) => isAll || ownerOf(r) === String(targetUserId));
    if (records.length === 0) continue;

    const ownerFilter = isAll ? {} : { [colName === 'users' ? '_id' : 'userId']: targetUserId };
    const liveRecords = await MODEL_MAP[colName].find(ownerFilter).lean();
    const liveById = new Map(liveRecords.map((r) => [String(r._id), r]));
    const singletonKey = SINGLETON_KEYS[colName];
    const liveByKey = singletonKey ? new Map(liveRecords.map((r) => [String(singletonKey(r)), r])) : null;

    const entry = { total: records.length, existing: 0, modified: 0, insert: [], reactivate: [], raiseCounter: [], liveIds: new Set(liveById.keys()) };
    for (const record of records) {
      const live = liveById.get(String(record._id)) || liveByKey?.get(String(singletonKey(record)));
      if (!live) {
        entry.insert.push(record);
      } else if (REACTIVATABLE_COLLECTIONS.has(colName) && live.isActive === false && record.isActive !== false) {
        entry.reactivate.push(live);
      } else {
        entry.existing += 1;
        if (new Date(record.updatedAt || 0).getTime() !== new Date(live.updatedAt || 0).getTime()) entry.modified += 1;
        // Never hand out an invoice number again that the restored invoices already use
        if (colName === 'invoiceCounters' && Number(record.seq) > Number(live.seq)) {
          entry.raiseCounter.push({ _id: live._id, userId: live.userId, seq: record.seq });
        }
      }
    }
    collections[colName] = entry;
  }

  // Cancelling an invoice removes its sale rows on purpose; bringing them back would distort stock history
  if (collections.stockLedgers?.insert.length) {
    const ids = collections.stockLedgers.insert.filter((r) => r.transactionType === 'SALE').map((r) => r.referenceId);
    const cancelled = idSet(
      await SalesInvoice.find({ _id: { $in: ids }, $or: [{ isDeleted: true }, { status: 'Cancelled' }] }, '_id').lean()
    );
    const { insert } = collections.stockLedgers;
    collections.stockLedgers.insert = insert.filter(
      (r) => r.transactionType !== 'SALE' || !cancelled.has(String(r.referenceId))
    );
    collections.stockLedgers.existing += insert.length - collections.stockLedgers.insert.length;
  }

  return { metadata, snapshotData, collections };
};

/**
 * A record may only be restored together with everything it belongs to. References that were already
 * broken when the backup was made are left as they were.
 */
const assertReferencesResolvable = (plan, selected) => {
  const backupIds = {};
  const availableIds = {};
  for (const colName of DEPENDENCY_ORDER) {
    const entry = plan.collections[colName];
    backupIds[colName] = entry ? idSet(plan.snapshotData[colName]) : new Set();
    availableIds[colName] = new Set([
      ...(entry?.liveIds || []),
      ...(selected.has(colName) ? idSet(entry?.insert) : []),
    ]);
  }

  for (const colName of selected) {
    for (const record of plan.collections[colName]?.insert || []) {
      for (const [path, target] of REFERENCES[colName]) {
        if (SINGLETON_KEYS[target]) continue;
        for (const id of readPath(record, path)) {
          if (backupIds[target].has(String(id)) && !availableIds[target].has(String(id))) {
            throw new AppError(
              `Cannot restore ${colName} without ${target}: a record depends on a missing ${target} record. Select both and try again.`,
              HTTP_STATUS.BAD_REQUEST
            );
          }
        }
      }
    }
  }
};

/** Splits the planned changes per shop, so that every shop is restored completely or not at all. */
const groupByShop = (plan, selected) => {
  const groups = new Map();
  for (const colName of DEPENDENCY_ORDER) {
    const entry = plan.collections[colName];
    if (!entry || !selected.has(colName)) continue;
    for (const action of ['insert', 'reactivate', 'raiseCounter']) {
      for (const record of entry[action]) {
        const owner = GLOBAL_COLLECTIONS.has(colName)
          ? GLOBAL_GROUP
          : String((colName === 'users' ? record._id : record.userId) || GLOBAL_GROUP);
        if (!groups.has(owner)) groups.set(owner, { owner, size: 0, changes: {} });
        const group = groups.get(owner);
        group.changes[colName] ||= { insert: [], reactivate: [], raiseCounter: [] };
        group.changes[colName][action].push(record);
        group.size += 1;
      }
    }
  }
  return [...groups.values()].sort((a, b) => (b.owner === GLOBAL_GROUP) - (a.owner === GLOBAL_GROUP));
};

/**
 * When only part of a shop was missing, totals stored on the surviving records are brought in line with
 * the restored ones. A shop restored as a whole keeps the totals from the backup untouched.
 */
const alignStoredTotals = async ({ owner, changes }, session, undo) => {
  const opt = session ? { session } : {};
  const inserted = (colName) => changes[colName]?.insert || [];

  const newProducts = idSet(inserted('products'));
  const newBatches = idSet(inserted('productBatches'));
  const productIds = new Set([...newProducts, ...inserted('productBatches').map((b) => String(b.productId))]);
  for (const productId of productIds) {
    const batches = await ProductBatch.find({ userId: owner, productId }, 'currentStock isActive isDeleted', opt).lean();
    const isMixed = !newProducts.has(productId) || batches.some((b) => !newBatches.has(String(b._id)));
    const product = isMixed && batches.length > 0
      ? await Product.findOne({ _id: productId, userId: owner }, 'totalStock', opt).lean()
      : null;
    if (!product) continue;
    const totalStock = batches
      .filter((b) => b.isDeleted !== true && b.isActive !== false)
      .reduce((sum, b) => sum + Math.max(0, Number(b.currentStock) || 0), 0);
    undo.push(() => Product.updateOne({ _id: productId, userId: owner }, { $set: { totalStock: product.totalStock } }));
    await Product.updateOne({ _id: productId, userId: owner }, { $set: { totalStock } }, opt);
  }

  const newInvoices = idSet(inserted('salesInvoices'));
  const paidInvoiceIds = new Set(
    inserted('customerPayments').map((p) => p.invoiceId && String(p.invoiceId)).filter((id) => id && !newInvoices.has(id))
  );
  for (const invoiceId of paidInvoiceIds) {
    const invoice = await SalesInvoice.findOne({ _id: invoiceId, userId: owner }, null, opt).lean();
    if (!invoice) continue;
    if (invoice.isDeleted || invoice.status === 'Cancelled') {
      // Same rule as cancelling an invoice: money already collected becomes customer advance
      await CustomerPayment.updateMany(
        { userId: owner, invoiceId, _id: { $in: inserted('customerPayments').map((p) => p._id) } },
        { $set: { invoiceId: null, paymentType: 'ADVANCE' } },
        opt
      );
      continue;
    }
    const payments = await CustomerPayment.find({ userId: owner, invoiceId, isDeleted: { $ne: true } }, 'amount', opt).lean();
    const total = Number(invoice.totalAmount) || 0;
    const collected = payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const paidAmount = Math.min(total, Math.max(Number(invoice.paidAmount) || 0, collected));
    const dueAmount = Math.max(0, total - paidAmount);
    const { paidAmount: oldPaid, dueAmount: oldDue, status, dueStatus } = invoice;
    undo.push(() => SalesInvoice.updateOne(
      { _id: invoiceId, userId: owner },
      { $set: { paidAmount: oldPaid, dueAmount: oldDue, status, dueStatus } }
    ));
    await SalesInvoice.updateOne(
      { _id: invoiceId, userId: owner },
      {
        $set: {
          paidAmount,
          dueAmount,
          status: calculateInvoicePaymentStatus(total, paidAmount, dueAmount),
          dueStatus: dueAmount <= 0 ? 'No Due' : 'Due In 30 Days',
        },
      },
      opt
    );
  }
};

/** Customer and supplier balances are derived values with their own calculators; run them after the commit. */
const recalculateBalances = async ({ owner, changes }) => {
  // The whole account was missing: balances came from the backup together with their records
  if (owner === GLOBAL_GROUP || changes.users?.insert.length) return;
  const idsFrom = (colName, field) => (changes[colName]?.insert || []).map((r) => r[field] && String(r[field]));
  const customers = new Set([...idsFrom('customers', '_id'), ...idsFrom('salesInvoices', 'customerId'), ...idsFrom('customerPayments', 'customer')]);
  const suppliers = new Set([...idsFrom('suppliers', '_id'), ...idsFrom('supplierLedgers', 'supplierId')]);
  for (const id of customers) if (id) await customerService.calculateCustomerBalance(id, owner);
  for (const id of suppliers) if (id) await supplierService.calculateSupplierBalance(id, owner);
};

const restoreGroup = async (group) => {
  const write = async (session) => {
    const opt = session ? { session } : {};
    const undo = [];
    try {
      for (const colName of DEPENDENCY_ORDER) {
        const change = group.changes[colName];
        if (!change) continue;
        const { collection } = MODEL_MAP[colName];

        for (let i = 0; i < change.insert.length; i += INSERT_BATCH_SIZE) {
          const batch = change.insert.slice(i, i + INSERT_BATCH_SIZE);
          try {
            const { insertedCount } = await collection.insertMany(batch, { ...opt, ordered: true });
            undo.push(() => collection.deleteMany({ _id: { $in: batch.map((r) => r._id) } }));
            if (insertedCount !== batch.length) throw new Error(`Only ${insertedCount} of ${batch.length} ${colName} were written`);
          } catch (err) {
            if (!session) {
              // ordered: true means exactly the first insertedCount records were written
              const written = batch.slice(0, err.result?.insertedCount ?? err.insertedCount ?? 0).map((r) => r._id);
              if (written.length) undo.push(() => collection.deleteMany({ _id: { $in: written } }));
            }
            if (err.code === 11000) {
              const indexName = /index: ([^ ]+)/.exec(err.message)?.[1] || '';
              const field = indexName.split('_').filter((part) => part && Number.isNaN(Number(part)) && part !== 'userId').join(', ');
              throw new AppError(
                `A different live record already uses the same ${field || 'unique value'} as a ${colName} record in the backup.`,
                HTTP_STATUS.CONFLICT
              );
            }
            throw err;
          }
        }

        for (const live of change.reactivate) {
          const flags = { isActive: true, deletedAt: null, deletedBy: null };
          undo.push(() => collection.updateOne(
            { _id: live._id },
            { $set: { isActive: live.isActive, deletedAt: live.deletedAt ?? null, deletedBy: live.deletedBy ?? null } }
          ));
          await collection.updateOne({ _id: live._id }, { $set: flags }, opt);
        }

        // Raising a counter is always safe, so it needs no undo
        for (const { _id, seq } of change.raiseCounter) {
          await collection.updateOne({ _id }, { $max: { seq } }, opt);
        }
      }
      if (group.owner !== GLOBAL_GROUP) await alignStoredTotals(group, session, undo);
    } catch (err) {
      if (!session) {
        for (const step of undo.reverse()) await step();
      }
      throw err;
    }
  };

  if (group.size > MAX_TRANSACTION_RECORDS) await write(null);
  else await withOptionalTransaction(write);
};

export const restoreService = {
  analyzeBackupForRestore: async ({ backupId, targetUserId = 'ALL' }) => {
    assertTarget(targetUserId);
    const plan = await buildRestorePlan({ backupId, targetUserId });

    let targetUser = { userId: 'ALL', ownerName: 'All Users (Full System)', mobile: 'N/A' };
    if (targetUserId !== 'ALL') {
      const user = (await User.findById(targetUserId).lean())
        || (plan.snapshotData.users || []).find((u) => String(u._id) === String(targetUserId));
      if (user) {
        targetUser = { userId: String(user._id), ownerName: user.ownerName || 'Unknown User', mobile: user.mobile || 'N/A' };
      }
    }

    const collectionSummaries = Object.entries(plan.collections).map(([collectionName, c]) => ({
      collectionName,
      totalInBackup: c.total,
      existingCount: c.existing,
      missingCount: c.insert.length + c.reactivate.length,
      modifiedCount: c.modified,
      toRestoreCount: c.insert.length + c.reactivate.length,
    }));
    const sum = (key) => collectionSummaries.reduce((acc, c) => acc + c[key], 0);

    return {
      backupId,
      backupCreatedAt: plan.metadata.createdAt,
      targetUser,
      summary: {
        totalAnalyzed: sum('totalInBackup'),
        totalExisting: sum('existingCount'),
        totalMissing: sum('missingCount'),
        totalModified: sum('modifiedCount'),
        totalToRestore: sum('missingCount'),
      },
      collectionSummaries,
    };
  },

  executeRestore: async ({
    backupId,
    targetUserId = 'ALL',
    selectedCollections = [],
    confirmationText = '',
    ticketId = '',
    adminUser,
    req,
  }) => {
    if (confirmationText !== 'RESTORE') {
      throw new AppError('Confirmation failed. You must type RESTORE to execute restoration.', HTTP_STATUS.BAD_REQUEST);
    }
    assertTarget(targetUserId);
    if (!Array.isArray(selectedCollections) || selectedCollections.some((c) => !Object.hasOwn(MODEL_MAP, c))) {
      throw new AppError('Unknown collection selected for restore.', HTTP_STATUS.BAD_REQUEST);
    }
    const selected = new Set(selectedCollections.length > 0 ? selectedCollections : DEPENDENCY_ORDER);
    // Invoices must never come back without the counter that prevents their numbers from being reused
    if (selected.has('salesInvoices')) selected.add('invoiceCounters');

    // Validate Support Ticket belonging to selected targetUserId
    if (ticketId && targetUserId !== 'ALL') {
      const cleanTicket = String(ticketId).trim();
      const ticketQuery = { $or: [{ ticketId: cleanTicket }] };
      if (mongoose.Types.ObjectId.isValid(cleanTicket)) {
        ticketQuery.$or.push({ _id: cleanTicket });
      }
      const ticketDoc = await SupportTicket.findOne(ticketQuery).lean();
      if (ticketDoc) {
        const ticketUserIdStr = String(ticketDoc.userId?._id || ticketDoc.userId);
        if (ticketUserIdStr !== String(targetUserId)) {
          throw new AppError(
            `Support Ticket #${ticketDoc.ticketId || cleanTicket} belongs to another user account. It cannot be attached to user recovery for ${targetUserId}.`,
            HTTP_STATUS.BAD_REQUEST
          );
        }
      }
    }

    let restoreHistory = null;
    let safetyBackupId = '';
    const now = new Date();
    const restoreId = `RESTORE-${now.toISOString().replace(/[-:T.]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    // One restore at a time across all servers; held in the backup database and renewed while it runs
    const lock = await acquireJobLock(RESTORE_LOCK, restoreId, {
      onHeartbeat: async (at) => {
        if (restoreHistory) await getRestoreHistoryModel(await getBackupDbConnection()).updateOne({ restoreId }, { $set: { heartbeatAt: at } });
      },
    });
    if (!lock) {
      throw new AppError('A restore is already in progress. Please wait for it to finish.', HTTP_STATUS.CONFLICT);
    }
    const audit = (action, details) => adminUser && logAdminAuditAction({
      adminId: adminUser._id,
      adminName: adminUser.ownerName,
      adminRole: adminUser.role,
      action,
      targetType: 'RESTORE',
      targetId: restoreId,
      targetName: restoreId,
      details,
      req,
    });

    try {
      // 1. Check the backup before anything is written
      await loadVerifiedSnapshot(backupId);

      // 2. Automatic safety backup of the current live data. Without it there is no restore.
      const safetyMetadata = await backupService.createDatabaseBackup({ adminUser, req, isSafety: true });
      safetyBackupId = safetyMetadata.backupId;

      const RestoreHistoryModel = getRestoreHistoryModel(await getBackupDbConnection());
      restoreHistory = await RestoreHistoryModel.create({
        restoreId,
        sourceBackupId: backupId,
        safetyBackupId,
        targetUserId,
        status: 'IN_PROGRESS',
        startedAt: now,
        createdByAdminId: adminUser?._id ? String(adminUser._id) : 'SYSTEM',
        createdByAdminName: adminUser?.ownerName || adminUser?.name || 'System Admin',
        ticketId: ticketId || '',
      });

      // 3. Plan from current live data and validate the whole plan
      const plan = await buildRestorePlan({ backupId, targetUserId });
      assertReferencesResolvable(plan, selected);
      const targetUser = targetUserId === 'ALL' ? null : (plan.snapshotData.users || []).find((u) => String(u._id) === String(targetUserId));
      restoreHistory.targetUserName = targetUserId === 'ALL' ? 'All Users' : targetUser?.ownerName || 'Unknown User';
      restoreHistory.targetUserMobile = targetUser?.mobile || '';

      // 4. Restore shop by shop, each one completely or not at all
      const results = new Map();
      const problems = [];
      for (const group of groupByShop(plan, selected)) {
        lock.assertHeld();
        let isRestored = true;
        try {
          await restoreGroup(group);
        } catch (err) {
          isRestored = false;
          problems.push(`${group.owner === GLOBAL_GROUP ? 'Platform data' : `Shop ${group.owner}`} was not changed: ${err.message}`);
        }
        for (const [colName, change] of Object.entries(group.changes)) {
          const count = change.insert.length + change.reactivate.length;
          if (count === 0) continue;
          const row = results.get(colName) || { collectionName: colName, missingCount: 0, restoredCount: 0, skippedCount: 0, failedCount: 0 };
          row.missingCount += count;
          row[isRestored ? 'restoredCount' : 'failedCount'] += count;
          results.set(colName, row);
        }
        if (isRestored) {
          if (group.owner !== GLOBAL_GROUP) {
            await Promise.allSettled([
              invalidateShopSettingsCache(group.owner),
              invalidateShopDiscountCache(group.owner),
              subscriptionService.invalidateSubscriptionCache(group.owner),
            ]);
          }
          try {
            await recalculateBalances(group);
          } catch (err) {
            problems.push(`Shop ${group.owner} was restored, but its balances could not be recalculated: ${err.message}`);
          }
        }
      }
      for (const [colName, entry] of Object.entries(plan.collections)) {
        const left = selected.has(colName) ? 0 : entry.insert.length + entry.reactivate.length;
        if (left === 0) continue;
        results.set(colName, { collectionName: colName, missingCount: left, restoredCount: 0, skippedCount: left, failedCount: 0 });
      }

      const collectionResults = [...results.values()];
      const sum = (key) => collectionResults.reduce((acc, r) => acc + r[key], 0);
      const totalRestored = sum('restoredCount');
      const totalFailed = sum('failedCount');

      restoreHistory.status = totalFailed > 0 && totalRestored === 0 ? 'FAILED' : problems.length > 0 ? 'PARTIAL' : 'COMPLETED';
      restoreHistory.completedAt = new Date();
      restoreHistory.errorMessage = problems.join(' | ').slice(0, 5000);
      restoreHistory.summary = {
        totalAnalyzed: Object.values(plan.collections).reduce((acc, c) => acc + c.total, 0),
        totalMissing: sum('missingCount'),
        totalRestored,
        totalSkipped: sum('skippedCount'),
        totalFailed,
      };
      restoreHistory.collectionResults = collectionResults;
      await restoreHistory.save();

      if (restoreHistory.status === 'FAILED') {
        throw new AppError(`Nothing was restored. ${problems.join(' ')}`, HTTP_STATUS.CONFLICT);
      }

      await audit(
        'DATABASE_RESTORE_COMPLETED',
        `Restore ${restoreHistory.status}: ${totalRestored} records restored, ${totalFailed} failed, from backup ${backupId} for target ${restoreHistory.targetUserName}. Pre-restore safety backup: ${safetyBackupId}.`
      );

      return {
        restoreId,
        sourceBackupId: backupId,
        safetyBackupId,
        status: restoreHistory.status,
        errorMessage: restoreHistory.errorMessage,
        summary: restoreHistory.summary,
        collectionResults,
      };
    } catch (err) {
      if (restoreHistory) {
        restoreHistory.status = 'FAILED';
        restoreHistory.errorMessage = err.message || 'Restore execution failed';
        await restoreHistory.save().catch(() => {});
      }
      await audit('DATABASE_RESTORE_FAILED', `Restore ${restoreId} failed: ${err.message}. Pre-restore safety backup: ${safetyBackupId || 'not created'}.`);
      throw err;
    } finally {
      await lock.release();
    }
  },

  getRestoreHistory: async () => {
    const backupConn = await getBackupDbConnection();
    const RestoreHistoryModel = getRestoreHistoryModel(backupConn);
    return await RestoreHistoryModel.find().sort({ createdAt: -1 }).lean();
  },
};

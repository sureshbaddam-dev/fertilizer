import mongoose from 'mongoose';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { logAdminAuditAction } from './admin.service.js';
import { logger } from '../../../config/logger.config.js';
import { isTransactionUnsupportedError } from '../../../utils/transaction.utils.js';

// Live Production Models from Main DB (READ-ONLY FOR BACKUP)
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

export const SINGLE_SNAPSHOT_LIMIT_BYTES = 12 * 1024 * 1024; // Leave headroom under MongoDB 16 MB BSON limit
export const CHUNK_TARGET_BYTES = 8 * 1024 * 1024;

// Extended JSON keeps ObjectId and Date values intact; plain JSON turns them into text
const { EJSON } = mongoose.mongo.BSON;

let isBackupInProgress = false;

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 KB';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/**
 * Splits snapshotData into BSON-safe JSON chunk strings <= chunkTargetBytes,
 * including splitting large individual collections across multiple chunks.
 */
export function serializeSnapshotToChunks(snapshotMap, chunkTargetBytes = CHUNK_TARGET_BYTES) {
  const chunks = [];
  let currentChunkMap = {};
  let currentBytes = 2; // '{}'

  const flushCurrentChunk = () => {
    if (Object.keys(currentChunkMap).length === 0) return;
    const payloadJson = EJSON.stringify(currentChunkMap);
    chunks.push({
      chunkIndex: chunks.length,
      payloadJson,
      sizeBytes: Buffer.byteLength(payloadJson),
    });
    currentChunkMap = {};
    currentBytes = 2;
  };

  for (const [colName, records] of Object.entries(snapshotMap || {})) {
    const arr = Array.isArray(records) ? records : [];
    if (arr.length === 0) {
      const emptyEntryBytes = Buffer.byteLength(JSON.stringify(colName)) + 4;
      if (currentBytes + emptyEntryBytes > chunkTargetBytes && Object.keys(currentChunkMap).length > 0) {
        flushCurrentChunk();
      }
      currentChunkMap[colName] = [];
      currentBytes += emptyEntryBytes;
      continue;
    }

    for (const record of arr) {
      const recordJson = EJSON.stringify(record);
      const recordBytes = Buffer.byteLength(recordJson) + 1;
      const keyOverhead = currentChunkMap[colName] ? 0 : Buffer.byteLength(JSON.stringify(colName)) + 5;

      if (currentBytes + keyOverhead + recordBytes > chunkTargetBytes && Object.keys(currentChunkMap).length > 0) {
        flushCurrentChunk();
      }

      if (!currentChunkMap[colName]) {
        currentChunkMap[colName] = [];
        currentBytes += Buffer.byteLength(JSON.stringify(colName)) + 5;
      }
      currentChunkMap[colName].push(record);
      currentBytes += recordBytes;
    }
  }

  flushCurrentChunk();
  return chunks.map((c) => ({ ...c, totalChunks: chunks.length }));
}

/**
 * Reassembles ordered BackupChunk documents back into snapshotData map.
 */
export function reassembleChunksToSnapshot(chunkDocs) {
  const snapshotData = {};
  const sorted = [...(chunkDocs || [])].sort((a, b) => a.chunkIndex - b.chunkIndex);
  for (const chunk of sorted) {
    const part = typeof chunk.payloadJson === 'string' ? EJSON.parse(chunk.payloadJson) : chunk.payloadJson;
    if (!part || typeof part !== 'object') continue;
    for (const [colName, records] of Object.entries(part)) {
      if (!Array.isArray(snapshotData[colName])) {
        snapshotData[colName] = [];
      }
      if (Array.isArray(records) && records.length > 0) {
        snapshotData[colName].push(...records);
      }
    }
  }
  return snapshotData;
}

export async function loadBackupSnapshotData(backupConn, backupId) {
  const { SnapshotModel, ChunkModel } = getBackupModels(backupConn);
  const snapshot = await SnapshotModel.findOne({ backupId }).lean();
  if (!snapshot || !snapshot.snapshotData) {
    throw new Error('Backup payload not found');
  }

  if (snapshot.snapshotData.__chunked === true) {
    const chunkDocs = await ChunkModel.find({ backupId }).sort({ chunkIndex: 1 }).lean();
    const isComplete = chunkDocs.length > 0
      && chunkDocs.length === snapshot.snapshotData.totalChunks
      && chunkDocs.every((chunk, index) => chunk.chunkIndex === index);
    if (!isComplete) {
      throw new Error('Backup chunk data is missing or corrupted');
    }
    return reassembleChunksToSnapshot(chunkDocs);
  }

  return snapshot.snapshotData;
}

/** Throws when a stored snapshot does not hold the number of records recorded for it. */
export function assertSnapshotMatchesStats(snapshotData, collectionStats) {
  for (const { collectionName, recordCount } of collectionStats || []) {
    const stored = snapshotData[collectionName]?.length || 0;
    if (stored !== recordCount) {
      throw new Error(`Backup is incomplete: ${collectionName} holds ${stored} of ${recordCount} records`);
    }
  }
}

/**
 * Reads all queries as of one moment, so a bill saved during the backup is either fully in it or not at all.
 * Standalone MongoDB has no snapshot reads; there the queries simply run one after another.
 */
async function readAtOnePointInTime(queries) {
  const readAll = async (session) => {
    const results = [];
    for (const query of queries) {
      results.push(await query().session(session).lean());
    }
    return results;
  };

  const session = await mongoose.startSession({ snapshot: true });
  try {
    return await readAll(session);
  } catch (err) {
    const isUnsupported = isTransactionUnsupportedError(err) || /snapshot/i.test(String(err?.message));
    if (!isUnsupported) throw err;
    logger.warn(`Backup without point-in-time reads: ${err.message}`);
    return await readAll(null);
  } finally {
    await session.endSession();
  }
}

export const backupService = {
  isBackupRunning: () => isBackupInProgress,
  loadSnapshotData: loadBackupSnapshotData,

  createDatabaseBackup: async ({ adminUser, req, isSafety = false }) => {
    if (isBackupInProgress) {
      throw new Error('Backup is currently in progress. Please wait for the current backup to finish.');
    }

    isBackupInProgress = true;
    let createdMetadata = null;
    let backupConn = null;

    try {
      const now = new Date();
      const dateStr = now.toISOString().replace(/[-:T.]/g, '').slice(0, 14);
      const randSuffix = String(Math.floor(100 + Math.random() * 900));
      const backupId = isSafety ? `SAFETY-${dateStr}-${randSuffix}` : `BACKUP-${dateStr}-${randSuffix}`;

      backupConn = await getBackupDbConnection();
      const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(backupConn);

      // Create initial IN_PROGRESS record in Backup DB
      createdMetadata = await MetadataModel.create({
        backupId,
        sourceDatabase: 'MAIN',
        destinationDatabase: 'BACKUP',
        status: 'IN_PROGRESS',
        createdByAdminId: adminUser?._id ? String(adminUser._id) : 'SYSTEM',
        createdByAdminName: adminUser?.ownerName || adminUser?.name || 'System Admin',
      });

      // 1. READ ALL LIVE ERP DATA FROM MAIN DB (READ-ONLY)
      const [
        users,
        shopSettings,
        shopDiscounts,
        brands,
        categories,
        companies,
        units,
        customers,
        customerPayments,
        suppliers,
        supplierLedgers,
        products,
        productBatches,
        purchases,
        purchaseItems,
        purchaseReturns,
        stockLedgers,
        salesInvoices,
        salesReturns,
        invoiceCounters,
        userSubscriptions,
        subscriptionPlans,
        subscriptionSettings,
        subscriptionHistories,
        coupons,
        paymentOrders,
        demoRequests,
        supportTickets,
        pushSubscriptions,
        systemSettings,
      ] = await readAtOnePointInTime([
        () => User.find().select('-passwordHash'),
        () => ShopSettings.find(),
        () => ShopDiscount.find(),
        () => Brand.find(),
        () => Category.find(),
        () => Company.find(),
        () => Unit.find(),
        () => Customer.find(),
        () => CustomerPayment.find(),
        () => Supplier.find(),
        () => SupplierLedger.find(),
        () => Product.find(),
        () => ProductBatch.find(),
        () => Purchase.find(),
        () => PurchaseItem.find(),
        () => PurchaseReturn.find(),
        () => StockLedger.find(),
        () => SalesInvoice.find(),
        () => SalesReturn.find(),
        () => InvoiceCounter.find(),
        () => UserSubscription.find(),
        () => SubscriptionPlan.find(),
        () => SubscriptionSettings.find(),
        () => SubscriptionHistory.find(),
        () => Coupon.find(),
        () => PaymentOrder.find(),
        () => DemoRequest.find(),
        () => SupportTicket.find(),
        () => PushSubscription.find(),
        () => SystemSetting.find(),
      ]);

      const snapshotMap = {
        users,
        shopSettings,
        shopDiscounts,
        brands,
        categories,
        companies,
        units,
        customers,
        customerPayments,
        suppliers,
        supplierLedgers,
        products,
        productBatches,
        purchases,
        purchaseItems,
        purchaseReturns,
        stockLedgers,
        salesInvoices,
        salesReturns,
        invoiceCounters,
        userSubscriptions,
        subscriptionPlans,
        subscriptionSettings,
        subscriptionHistories,
        coupons,
        paymentOrders,
        demoRequests,
        supportTickets,
        pushSubscriptions,
        systemSettings,
      };

      // 2. CALCULATE COLLECTION STATS AND TOTAL RECORDS
      let totalRecords = 0;
      let totalSizeBytes = 0;
      const collectionStats = [];

      for (const [colName, records] of Object.entries(snapshotMap)) {
        const count = records.length;
        totalRecords += count;
        const colSizeBytes = Buffer.byteLength(JSON.stringify(records));
        totalSizeBytes += colSizeBytes;
        collectionStats.push({
          collectionName: colName,
          recordCount: count,
          sizeBytes: colSizeBytes,
        });
      }

      const sizeFormatted = formatBytes(totalSizeBytes);

      // 3. STORE SNAPSHOT IN SEPARATE BACKUP DB (single doc under 12MB, chunked above)
      let isChunked = false;
      let chunkCount = 0;
      if (totalSizeBytes <= SINGLE_SNAPSHOT_LIMIT_BYTES) {
        await SnapshotModel.create({
          backupId,
          snapshotData: snapshotMap,
        });
      } else {
        const chunks = serializeSnapshotToChunks(snapshotMap);
        isChunked = true;
        chunkCount = chunks.length;
        if (chunks.length > 0) {
          await ChunkModel.insertMany(
            chunks.map((c) => ({
              backupId,
              chunkIndex: c.chunkIndex,
              totalChunks: c.totalChunks,
              payloadJson: c.payloadJson,
              sizeBytes: c.sizeBytes,
            }))
          );
        }
        await SnapshotModel.create({
          backupId,
          snapshotData: {
            __chunked: true,
            totalChunks: chunkCount,
          },
        });
      }

      // 3a. READ THE STORED SNAPSHOT BACK: a backup counts as completed only if it can be loaded again
      assertSnapshotMatchesStats(await loadBackupSnapshotData(backupConn, backupId), collectionStats);

      // 3b. UPSERT RAW COLLECTION DOCUMENTS IN VEDIXA_BACKUPS (PRESERVE _id, NO DUPLICATES)
      const BULK_BATCH_SIZE = 1000;
      for (const [colName, records] of Object.entries(snapshotMap)) {
        if (records && records.length > 0) {
          try {
            const rawCollection = backupConn.collection(colName);
            for (let i = 0; i < records.length; i += BULK_BATCH_SIZE) {
              const batch = records.slice(i, i + BULK_BATCH_SIZE);
              const bulkOps = batch.map((doc) => ({
                replaceOne: {
                  filter: { _id: doc._id },
                  replacement: doc,
                  upsert: true,
                },
              }));
              await rawCollection.bulkWrite(bulkOps);
            }
          } catch (colErr) {
            console.error(`Warning: Failed to sync raw collection ${colName} into backup DB:`, colErr.message);
          }
        }
      }

      // 4. MARK METADATA COMPLETED
      createdMetadata.status = 'COMPLETED';
      createdMetadata.collectionsCount = Object.keys(snapshotMap).length;
      createdMetadata.totalRecordsCount = totalRecords;
      createdMetadata.sizeBytes = totalSizeBytes;
      createdMetadata.sizeFormatted = sizeFormatted;
      createdMetadata.isChunked = isChunked;
      createdMetadata.chunkCount = chunkCount;
      createdMetadata.collectionStats = collectionStats;
      createdMetadata.completedAt = new Date();
      await createdMetadata.save();

      // 5. AUDIT LOG
      if (adminUser) {
        await logAdminAuditAction({
          adminId: adminUser._id,
          adminName: adminUser.ownerName,
          adminRole: adminUser.role,
          action: 'DATABASE_BACKUP_CREATED',
          targetType: 'BACKUP',
          targetId: backupId,
          targetName: backupId,
          details: `Created full database snapshot ${backupId} (${sizeFormatted}, ${totalRecords} records) in Backup MongoDB Atlas.`,
          req,
        });
      }

      return createdMetadata;
    } catch (err) {
      if (createdMetadata) {
        createdMetadata.status = 'FAILED';
        createdMetadata.errorMessage = err.message || 'Backup execution failed';
        await createdMetadata.save().catch(() => {});
      }
      throw err;
    } finally {
      isBackupInProgress = false;
    }
  },

  getBackupOverview: async () => {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);

    const [totalBackups, latestBackup] = await Promise.all([
      MetadataModel.countDocuments(),
      MetadataModel.findOne().sort({ createdAt: -1 }).lean(),
    ]);

    return {
      lastBackupTime: latestBackup ? latestBackup.createdAt : null,
      lastBackupStatus: latestBackup ? latestBackup.status : 'NO_BACKUPS',
      totalBackups: totalBackups || 0,
      latestBackupSize: latestBackup ? latestBackup.sizeFormatted : '0 KB',
      isBackupRunning: isBackupInProgress,
    };
  },

  getBackupHistory: async () => {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);
    return await MetadataModel.find().sort({ createdAt: -1 }).lean();
  },

  getBackupDetails: async (backupId) => {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);
    const metadata = await MetadataModel.findOne({ backupId }).lean();
    if (!metadata) throw new Error('Backup metadata not found');
    return metadata;
  },

  downloadBackupPayload: async (backupId, adminUser, req) => {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);

    const metadata = await MetadataModel.findOne({ backupId }).lean();
    if (!metadata) throw new Error('Backup payload not found');

    const snapshotData = await loadBackupSnapshotData(backupConn, backupId);

    if (adminUser) {
      await logAdminAuditAction({
        adminId: adminUser._id,
        adminName: adminUser.ownerName,
        adminRole: adminUser.role,
        action: 'DATABASE_BACKUP_DOWNLOADED',
        targetType: 'BACKUP',
        targetId: backupId,
        targetName: backupId,
        details: `Downloaded database snapshot ${backupId}.`,
        req,
      });
    }

    return {
      metadata,
      snapshotData,
    };
  },

  deleteBackup: async (backupId, confirmationText, adminUser, req) => {
    if (confirmationText !== 'DELETE') {
      throw new Error('Deletion cancelled. You must type DELETE to confirm removal.');
    }

    const backupConn = await getBackupDbConnection();
    const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(backupConn);

    const metadata = await MetadataModel.findOne({ backupId });
    if (!metadata) throw new Error('Backup record not found');

    await Promise.all([
      MetadataModel.deleteOne({ backupId }),
      SnapshotModel.deleteOne({ backupId }),
      ChunkModel.deleteMany({ backupId }),
    ]);

    if (adminUser) {
      await logAdminAuditAction({
        adminId: adminUser._id,
        adminName: adminUser.ownerName,
        adminRole: adminUser.role,
        action: 'DATABASE_BACKUP_DELETED',
        targetType: 'BACKUP',
        targetId: backupId,
        targetName: backupId,
        details: `Permanently deleted database backup snapshot ${backupId} from Backup MongoDB Atlas.`,
        req,
      });
    }

    return { message: `Backup ${backupId} permanently deleted.` };
  },
};

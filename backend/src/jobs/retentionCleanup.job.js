import { Product } from '../modules/products/models/product.model.js';
import { ProductBatch } from '../modules/products/models/productBatch.model.js';
import { StockLedger } from '../modules/purchases/models/stockLedger.model.js';
import { Supplier } from '../modules/suppliers/models/supplier.model.js';
import { SupplierLedger } from '../modules/suppliers/models/supplierLedger.model.js';
import { Purchase } from '../modules/purchases/models/purchase.model.js';
import { SalesInvoice } from '../modules/sales/models/salesInvoice.model.js';
import { PurchaseItem } from '../modules/purchases/models/purchaseItem.model.js';
import { PurchaseReturn } from '../modules/purchases/models/purchaseReturn.model.js';
import { redisService } from '../services/redis.service.js';
import { logger } from '../config/logger.config.js';

let isJobRunning = false;
let schedulerTimer = null;

/**
 * 90-Day Product Soft-Delete Retention & Safety Cleanup Job
 * Safely purges soft-deleted products older than 90 days ONLY if they contain no historical
 * sales, purchase, stock, batch, or ledger records.
 * 
 * Guarantees:
 * - Records < 90 days old are retained.
 * - Missing or invalid userId records fail safe (skipped).
 * - Every deletion is strictly tenant-scoped (userId).
 * - Referenced records are preserved.
 */
export async function cleanupSoftDeletedProductsOlderThan90Days({ targetUserId = null } = {}) {
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  const filter = {
    isActive: false,
    deletedAt: { $ne: null, $lte: ninetyDaysAgo },
  };

  if (targetUserId) {
    filter.userId = targetUserId;
  }

  const eligibleProducts = await Product.find(filter).lean().exec();

  if (!eligibleProducts || eligibleProducts.length === 0) {
    return { cleanedCount: 0, skippedCount: 0 };
  }

  let cleanedCount = 0;
  let skippedCount = 0;

  for (const prod of eligibleProducts) {
    try {
      if (!prod.userId) {
        logger.warn(`⚠️ Soft-deleted Product '${prod.name}' [${prod._id}] has no userId. Skipping for safety.`);
        skippedCount += 1;
        continue;
      }

      // Check all possible references across modules
      const [hasSales, hasPurchases, hasActiveBatches, hasAnyBatchesWithStock, hasStockLedger, hasReturns] = await Promise.all([
        SalesInvoice.exists({ 'items.productId': prod._id }),
        PurchaseItem.exists({ productId: prod._id }),
        ProductBatch.exists({ productId: prod._id, isDeleted: { $ne: true } }),
        ProductBatch.exists({ productId: prod._id, currentStock: { $gt: 0 } }),
        StockLedger.exists({ productId: prod._id }),
        PurchaseReturn.exists({ productId: prod._id }),
      ]);

      if (
        hasSales ||
        hasPurchases ||
        hasActiveBatches ||
        hasAnyBatchesWithStock ||
        hasStockLedger ||
        hasReturns ||
        (prod.totalStock && prod.totalStock > 0)
      ) {
        logger.info(`ℹ️ Soft-deleted Product '${prod.name}' [${prod._id}] is >90 days old but retained to preserve inventory/financial/accounting history.`);
        skippedCount += 1;
        continue;
      }

      // Clean up orphaned soft-deleted batches strictly scoped to this tenant
      await ProductBatch.deleteMany({ productId: prod._id, userId: prod.userId, isDeleted: true });

      // Permanently delete product strictly scoped to this tenant
      const result = await Product.deleteOne({ _id: prod._id, userId: prod.userId });
      if (result.deletedCount > 0) {
        cleanedCount += 1;
        logger.info(`🗑️ Permanently cleaned up unreferenced soft-deleted Product '${prod.name}' [${prod._id}] for tenant [${prod.userId}] (Deleted at: ${prod.deletedAt})`);
      } else {
        skippedCount += 1;
      }
    } catch (err) {
      logger.error({ err: err.message, productId: prod._id }, 'Error cleaning up product record');
      skippedCount += 1;
    }
  }

  return { cleanedCount, skippedCount };
}

/**
 * 90-Day Supplier Soft-Delete Retention & Safety Cleanup Job
 * Safely purges soft-deleted suppliers older than 90 days ONLY if they contain no historical
 * purchases, returns, or ledger entries.
 * 
 * Guarantees:
 * - Records < 90 days old are retained.
 * - Missing or invalid userId records fail safe (skipped).
 * - Every deletion is strictly tenant-scoped (userId).
 * - Referenced records and outstanding balances are preserved.
 */
export async function cleanupSoftDeletedSuppliersOlderThan90Days({ targetUserId = null } = {}) {
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  const filter = {
    isActive: false,
    deletedAt: { $ne: null, $lte: ninetyDaysAgo },
  };

  if (targetUserId) {
    filter.userId = targetUserId;
  }

  const eligibleSuppliers = await Supplier.find(filter).lean().exec();

  if (!eligibleSuppliers || eligibleSuppliers.length === 0) {
    return { cleanedCount: 0, skippedCount: 0 };
  }

  let cleanedCount = 0;
  let skippedCount = 0;

  for (const sup of eligibleSuppliers) {
    try {
      if (!sup.userId) {
        logger.warn(`⚠️ Soft-deleted Supplier '${sup.name}' [${sup._id}] has no userId. Skipping for safety.`);
        skippedCount += 1;
        continue;
      }

      // Check financial balance
      if (sup.outstandingBalance && Math.abs(Number(sup.outstandingBalance)) > 0) {
        logger.info(`ℹ️ Soft-deleted Supplier '${sup.name}' [${sup._id}] is >90 days old but retained due to non-zero balance (${sup.outstandingBalance}).`);
        skippedCount += 1;
        continue;
      }

      // Check references across ledger, purchases, and returns
      const [hasLedgers, hasPurchases, hasReturns] = await Promise.all([
        SupplierLedger.exists({ supplierId: sup._id }),
        Purchase.exists({ supplierId: sup._id }),
        PurchaseReturn.exists({ supplierId: sup._id }),
      ]);

      if (hasLedgers || hasPurchases || hasReturns) {
        logger.info(`ℹ️ Soft-deleted Supplier '${sup.name}' [${sup._id}] is >90 days old but retained to preserve ledger & transaction history.`);
        skippedCount += 1;
        continue;
      }

      // Permanently delete supplier strictly scoped to this tenant
      const result = await Supplier.deleteOne({ _id: sup._id, userId: sup.userId });
      if (result.deletedCount > 0) {
        cleanedCount += 1;
        logger.info(`🗑️ Permanently cleaned up unreferenced soft-deleted Supplier '${sup.name}' [${sup._id}] for tenant [${sup.userId}] (Deleted at: ${sup.deletedAt})`);
      } else {
        skippedCount += 1;
      }
    } catch (err) {
      logger.error({ err: err.message, supplierId: sup._id }, 'Error cleaning up supplier record');
      skippedCount += 1;
    }
  }

  return { cleanedCount, skippedCount };
}

/**
 * 90-Day Purchase Soft-Delete Retention & Safety Cleanup Job
 * Safely purges soft-deleted purchases older than 90 days ONLY if they contain no active stock
 * or historical ledger dependencies.
 * 
 * Guarantees:
 * - Records < 90 days old are retained.
 * - Missing or invalid userId records fail safe (skipped).
 * - Every deletion is strictly tenant-scoped (userId).
 * - Active batches, active ledgers, and return records are preserved.
 */
export async function cleanupSoftDeletedPurchasesOlderThan90Days({ targetUserId = null } = {}) {
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  const filter = {
    isDeleted: true,
    deletedAt: { $ne: null, $lte: ninetyDaysAgo },
  };

  if (targetUserId) {
    filter.userId = targetUserId;
  }

  const eligiblePurchases = await Purchase.find(filter).lean().exec();

  if (!eligiblePurchases || eligiblePurchases.length === 0) {
    return { cleanedCount: 0, skippedCount: 0 };
  }

  let cleanedCount = 0;
  let skippedCount = 0;

  for (const pur of eligiblePurchases) {
    try {
      if (!pur.userId) {
        logger.warn(`⚠️ Soft-deleted Purchase #${pur.purchaseNumber} [${pur._id}] has no userId. Skipping for safety.`);
        skippedCount += 1;
        continue;
      }

      // Check active ledger, active batches, stock, and returns
      const [hasActiveLedger, hasActiveBatches, hasBatchesWithStock, hasReturns] = await Promise.all([
        SupplierLedger.exists({ purchaseId: pur._id, isDeleted: { $ne: true } }),
        ProductBatch.exists({ purchaseId: pur._id, isDeleted: { $ne: true } }),
        ProductBatch.exists({ purchaseId: pur._id, currentStock: { $gt: 0 } }),
        PurchaseReturn.exists({ purchaseId: pur._id }),
      ]);

      if (hasActiveLedger || hasActiveBatches || hasBatchesWithStock || hasReturns) {
        logger.info(`ℹ️ Soft-deleted Purchase #${pur.purchaseNumber} [${pur._id}] is >90 days old but retained due to ledger or batch integrity.`);
        skippedCount += 1;
        continue;
      }

      // Clean up linked purchase items and batches strictly scoped to this tenant
      await PurchaseItem.deleteMany({ purchaseId: pur._id, userId: pur.userId });
      await ProductBatch.deleteMany({ purchaseId: pur._id, userId: pur.userId, isDeleted: true });

      // Permanently delete purchase strictly scoped to this tenant
      const result = await Purchase.deleteOne({ _id: pur._id, userId: pur.userId });
      if (result.deletedCount > 0) {
        cleanedCount += 1;
        logger.info(`🗑️ Permanently cleaned up soft-deleted Purchase #${pur.purchaseNumber} [${pur._id}] for tenant [${pur.userId}] (Deleted at: ${pur.deletedAt})`);
      } else {
        skippedCount += 1;
      }
    } catch (err) {
      logger.error({ err: err.message, purchaseId: pur._id }, 'Error cleaning up purchase record');
      skippedCount += 1;
    }
  }

  return { cleanedCount, skippedCount };
}

/**
 * Master Retention Cleanup Coordinator
 * Executes all 90-day retention cleanup jobs with atomic distributed lock & in-memory mutex
 * to strictly prevent concurrent or overlapping executions.
 */
export async function runRetentionCleanupJob(options = {}) {
  if (isJobRunning) {
    logger.warn('⚠️ Retention cleanup job is already executing in this process. Skipping concurrent execution.');
    return { skipped: true, reason: 'ALREADY_RUNNING_IN_PROCESS' };
  }

  const LOCK_KEY = 'lock:retention_cleanup';
  const acquiredLock = await redisService.setNx(LOCK_KEY, { startedAt: new Date() }, 3600);
  if (!acquiredLock) {
    logger.warn('⚠️ Retention cleanup job lock already acquired by another worker/process. Skipping concurrent execution.');
    return { skipped: true, reason: 'LOCKED_BY_ANOTHER_PROCESS' };
  }

  isJobRunning = true;
  logger.info('🚀 Starting 90-Day Soft-Delete Retention & Safety Cleanup Job...');

  try {
    const productResults = await cleanupSoftDeletedProductsOlderThan90Days(options);
    const supplierResults = await cleanupSoftDeletedSuppliersOlderThan90Days(options);
    const purchaseResults = await cleanupSoftDeletedPurchasesOlderThan90Days(options);

    const summary = {
      timestamp: new Date().toISOString(),
      products: productResults,
      suppliers: supplierResults,
      purchases: purchaseResults,
    };

    logger.info(
      `✅ Retention Cleanup Completed: ` +
      `Products Purged: ${productResults.cleanedCount} (Skipped: ${productResults.skippedCount}), ` +
      `Suppliers Purged: ${supplierResults.cleanedCount} (Skipped: ${supplierResults.skippedCount}), ` +
      `Purchases Purged: ${purchaseResults.cleanedCount} (Skipped: ${purchaseResults.skippedCount})`
    );

    return summary;
  } catch (err) {
    logger.error({ err: err.message }, '❌ Error during retention cleanup job execution');
    throw err;
  } finally {
    isJobRunning = false;
    await redisService.del(LOCK_KEY);
  }
}

/**
 * Registers and starts the retention cleanup scheduler.
 * Runs once daily during low-traffic window (03:00 AM server time).
 * Guarded against multiple registrations during development reloads.
 */
export function startRetentionCleanupScheduler() {
  if (global.__retentionSchedulerInitialized) {
    logger.info('ℹ️ Retention cleanup scheduler already initialized. Skipping duplicate setup.');
    return;
  }

  global.__retentionSchedulerInitialized = true;

  const scheduleNextRun = () => {
    const now = new Date();
    const nextRun = new Date(now);
    nextRun.setHours(3, 0, 0, 0); // 03:00 AM low-traffic window

    if (nextRun <= now) {
      nextRun.setDate(nextRun.getDate() + 1);
    }

    const delayMs = nextRun.getTime() - now.getTime();
    logger.info(`⏰ Retention cleanup scheduled for ${nextRun.toISOString()} (in ${Math.round(delayMs / 60000)} minutes)`);

    schedulerTimer = setTimeout(async () => {
      try {
        await runRetentionCleanupJob();
      } catch (err) {
        logger.error({ err: err.message }, 'Error in scheduled retention cleanup execution');
      } finally {
        scheduleNextRun();
      }
    }, delayMs);

    if (schedulerTimer && typeof schedulerTimer.unref === 'function') {
      schedulerTimer.unref();
    }
  };

  scheduleNextRun();
}

/**
 * Stops the retention cleanup scheduler and clears timers.
 */
export function stopRetentionCleanupScheduler() {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  global.__retentionSchedulerInitialized = false;
  logger.info('🛑 Retention cleanup scheduler stopped.');
}

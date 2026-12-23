/**
 * Which batches may be sold, and in which order (same rules as the server,
 * backend/src/modules/products/batchSelection.js):
 *  - a batch can be sold up to and including its expiry date (India time);
 *  - the batch that expires first is sold first; undated batches come after dated ones.
 */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export const startOfTodayIST = (now = new Date()) => {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - IST_OFFSET_MS);
};

export const isBatchExpired = (batch, now = new Date()) =>
  Boolean(batch?.expiryDate) && new Date(batch.expiryDate) < startOfTodayIST(now);

const time = (value, fallback) => (value ? new Date(value).getTime() : fallback);

/** When the batch's stock was bought: its purchase date (fifoDate, sent by the server), else when it was entered. */
export const batchPurchaseTime = (batch) => time(batch?.fifoDate || batch?.createdAt, 0);

/**
 * Selling order: the batch that expires first goes first (undated batches after dated ones); among
 * batches with the same expiry, the one bought first (purchase date) goes first; then the one entered
 * first; then the record id, so the order never depends on how the database returned the rows.
 */
export const compareBatchesFefo = (a, b) =>
  time(a.expiryDate, Infinity) - time(b.expiryDate, Infinity)
  || batchPurchaseTime(a) - batchPurchaseTime(b)
  || time(a.createdAt, 0) - time(b.createdAt, 0)
  || String(a._id).localeCompare(String(b._id));

/** Stocked, unexpired batches in selling order. */
export const sellableBatches = (batches = [], now = new Date()) => batches
  .filter((b) => Number(b.currentStock ?? b.quantityRemaining ?? 0) > 0 && b.isDeleted !== true && b.isActive !== false && !isBatchExpired(b, now))
  .sort(compareBatchesFefo);

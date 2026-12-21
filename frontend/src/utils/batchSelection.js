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

export const compareBatchesFefo = (a, b) =>
  time(a.expiryDate, Infinity) - time(b.expiryDate, Infinity)
  || time(a.createdAt, 0) - time(b.createdAt, 0)
  || String(a._id).localeCompare(String(b._id));

/** Stocked, unexpired batches in selling order. */
export const sellableBatches = (batches = [], now = new Date()) => batches
  .filter((b) => Number(b.currentStock ?? b.quantityRemaining ?? 0) > 0 && b.isDeleted !== true && b.isActive !== false && !isBatchExpired(b, now))
  .sort(compareBatchesFefo);

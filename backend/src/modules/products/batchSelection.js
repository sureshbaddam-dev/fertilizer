/**
 * Which batches may be sold, and in which order.
 *  - A batch can be sold up to and including its expiry date (India time).
 *  - The batch that expires first is sold first (FEFO); batches without an expiry date come
 *    after dated ones; ties go to the batch bought first (purchase date), then the one entered first.
 * The website has the same rules in frontend/src/utils/batchSelection.js.
 */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The moment today's date started in India. */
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

/**
 * Splits the stocked batches of one product.
 * sellable: in selling order. expiredQty: stock that may not be sold. hasBatchStock: whether this
 * product is managed by batches at all (products from before batches existed are not).
 */
export const splitBatchesForSale = (batches = [], now = new Date()) => {
  const stocked = batches.filter((b) => Number(b.currentStock) > 0 && b.isDeleted !== true && b.isActive !== false);
  const sellable = stocked.filter((b) => !isBatchExpired(b, now)).sort(compareBatchesFefo);
  const expiredQty = stocked.filter((b) => isBatchExpired(b, now)).reduce((sum, b) => sum + Number(b.currentStock), 0);
  return {
    sellable,
    sellableQty: sellable.reduce((sum, b) => sum + Number(b.currentStock), 0),
    expiredQty,
    hasBatchStock: stocked.length > 0,
  };
};

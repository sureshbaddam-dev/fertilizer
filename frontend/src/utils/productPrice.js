import { sellableBatches } from './batchSelection.js';

/**
 * The price a product is sold at right now, and the batch it comes from.
 *
 * Billing on the server takes stock from the batch that expires first (batchSelection.js has the same
 * rule) and charges that batch's selling price; the product's default selling price applies only when
 * the batch has none, or the product has no batches. Everything that shows a price before a product is
 * on the bill must use this, so the price on the card is the price on the bill.
 */
export const getSalePrice = (product, now = new Date()) => {
  const batches = sellableBatches(Array.isArray(product?.batches) ? product.batches : [], now);
  const batch = batches[0] || null;
  const defaultPrice = Number(product?.defaultSellingPrice || product?.sellingPrice || product?.price || 0);
  const batchPrice = Number(batch?.sellingPrice) || 0;
  return {
    price: batchPrice || defaultPrice,
    batch,
    batchNumber: batch?.batchNumber || '',
  };
};

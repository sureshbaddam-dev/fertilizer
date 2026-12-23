import mongoose from 'mongoose';
import { Purchase } from '../purchases/models/purchase.model.js';

/**
 * Gives every batch a `fifoDate`: the date its stock was bought.
 *  - a batch from a purchase bill: that bill's purchase date (read live, so editing the bill's date
 *    moves the batch too);
 *  - an opening-stock batch: its stored date, which is the opening-stock date;
 *  - anything else: the time the batch was entered.
 * Batches are changed in place and returned. Nothing is written to the database.
 */
export async function attachFifoDates(batches, userId, session = null) {
  const list = Array.isArray(batches) ? batches : [];
  const purchaseIds = [...new Set(list
    .map((b) => b?.purchaseId?._id || b?.purchaseId)
    .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
    .map(String))];
  const dates = new Map();
  if (purchaseIds.length > 0) {
    const filter = { _id: { $in: purchaseIds } };
    if (userId) filter.userId = userId;
    const purchases = await Purchase.find(filter, 'purchaseDate', session ? { session } : {}).lean().exec();
    for (const p of purchases) if (p.purchaseDate) dates.set(String(p._id), p.purchaseDate);
  }
  for (const b of list) {
    if (!b) continue;
    const pid = b.purchaseId?._id || b.purchaseId;
    const fromPurchase = pid ? dates.get(String(pid)) : null;
    b.fifoDate = fromPurchase || b.createdAt || null;
  }
  return list;
}

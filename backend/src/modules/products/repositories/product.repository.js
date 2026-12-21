import { Product } from '../models/product.model.js';
import { ProductBatch } from '../models/productBatch.model.js';
import { createBaseMasterRepository } from '../../../common/baseMaster.repository.js';
import { requireUserId } from '../../../common/tenantScope.js';

const baseRepo = createBaseMasterRepository(Product);

export const productRepository = {
  ...baseRepo,

  async findAllPopulated(filter = {}, options = {}) {
    const query = Product.find({ ...filter, userId: requireUserId(filter.userId) })
      .populate('brandId', 'name shortName logo')
      .populate('categoryId', 'name slug icon color')
      .populate('defaultUnitId', 'name shortName allowDecimals')
      .lean();

    if (options.sort) query.sort(options.sort);
    if (options.skip) query.skip(options.skip);
    if (options.limit) query.limit(options.limit);
    return await query.exec();
  },

  async findByIdPopulated(id, userId) {
    return await Product.findOne({ _id: id, userId: requireUserId(userId) })
      .populate('brandId', 'name shortName logo')
      .populate('categoryId', 'name slug icon color')
      .populate('defaultUnitId', 'name shortName allowDecimals')
      .exec();
  },

  async incrementStock(productId, qty, session = null, userId = null, extraUpdates = {}) {
    const opts = session ? { session } : {};
    const filter = { _id: productId, userId: requireUserId(userId) };
    const update = { $inc: { totalStock: qty } };
    if (extraUpdates && Object.keys(extraUpdates).length > 0) {
      update.$set = extraUpdates;
    }
    return await Product.findOneAndUpdate(
      filter,
      update,
      { returnDocument: 'after', ...opts }
    ).exec();
  },

  async findBatch(productId, batchNumber, session = null, userId = null) {
    const opts = session ? { session } : {};
    const filter = { productId, batchNumber, userId: requireUserId(userId) };
    return await ProductBatch.findOne(filter, null, opts).exec();
  },

  async findBatchesByProduct(productId, userId) {
    const filter = { productId, userId: requireUserId(userId), isDeleted: { $ne: true } };
    return await ProductBatch.find(filter).sort({ createdAt: 1 }).exec();
  },

  async upsertBatch(batchData, session = null) {
    const { productId, batchNumber, quantity = 0, userId, ...rest } = batchData;

    const filter = { productId, batchNumber, userId: requireUserId(userId) };
    let batch = await ProductBatch.findOne(filter, null, session ? { session } : {});
    if (batch) {
      if (quantity) {
        batch.initialQuantity = (batch.initialQuantity || 0) + quantity;
        batch.currentStock += quantity;
      }
      if (rest.purchaseRate !== undefined) batch.purchaseRate = Number(rest.purchaseRate) || 0;
      if (rest.mrp !== undefined) batch.mrp = Number(rest.mrp) || 0;
      if (rest.sellingPrice !== undefined) batch.sellingPrice = Number(rest.sellingPrice) || 0;
      if (rest.expiryDate) batch.expiryDate = rest.expiryDate;
      if (rest.mfgDate) batch.mfgDate = rest.mfgDate;
      batch.isActive = batch.currentStock > 0;
      await batch.save(session ? { session } : {});
      return batch;
    } else {
      const initQty = Number(quantity) || Number(rest.currentStock) || Number(rest.initialQuantity) || 0;
      const [newBatch] = await ProductBatch.create(
        [{
          productId,
          batchNumber,
          userId,
          initialQuantity: initQty,
          currentStock: initQty,
          purchaseRate: Number(rest.purchaseRate) || 0,
          mrp: Number(rest.mrp) || 0,
          sellingPrice: Number(rest.sellingPrice) || 0,
          isActive: true,
          ...rest,
        }],
        session ? { session } : {}
      );
      return newBatch;
    }
  },
};

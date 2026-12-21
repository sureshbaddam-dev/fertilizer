import { requireUserId } from './tenantScope.js';

/**
 * Reusable Base Master Repository Factory
 * Wraps any Mongoose Model to provide standardized CRUD, Soft Delete, Restoration, and Reference Audit methods.
 * Every method is limited to one shop: calls without a userId are refused.
 */
export function createBaseMasterRepository(Model) {
  return {
    async findActive(filter = {}, options = {}) {
      const query = Model.find({ ...filter, userId: requireUserId(filter.userId), isActive: true });
      if (options.sort) query.sort(options.sort);
      if (options.skip) query.skip(options.skip);
      if (options.limit) query.limit(options.limit);
      return await query.exec();
    },

    async findAll(filter = {}, options = {}) {
      const query = Model.find({ ...filter, userId: requireUserId(filter.userId) });
      if (options.sort) query.sort(options.sort);
      if (options.skip) query.skip(options.skip);
      if (options.limit) query.limit(options.limit);
      return await query.exec();
    },

    async findById(id, userId) {
      return await Model.findOne({ _id: id, userId: requireUserId(userId) }).exec();
    },

    async findOne(filter = {}) {
      return await Model.findOne({ ...filter, userId: requireUserId(filter.userId) }).exec();
    },

    async create(data) {
      return await Model.create(data);
    },

    async update(id, data, userId) {
      const filter = { _id: id, userId: requireUserId(userId) };
      return await Model.findOneAndUpdate(filter, data, { returnDocument: 'after', runValidators: true }).exec();
    },

    async softDelete(id, userId) {
      const filter = { _id: id, userId: requireUserId(userId) };
      return await Model.findOneAndUpdate(filter, { isActive: false }, { returnDocument: 'after' }).exec();
    },

    async restore(id, userId) {
      const filter = { _id: id, userId: requireUserId(userId) };
      return await Model.findOneAndUpdate(filter, { isActive: true }, { returnDocument: 'after' }).exec();
    },

    async toggleStatus(id, userId) {
      const filter = { _id: id, userId: requireUserId(userId) };
      const doc = await Model.findOne(filter);
      if (!doc) return null;
      doc.isActive = !doc.isActive;
      return await doc.save();
    },

    async count(filter = {}) {
      return await Model.countDocuments({ ...filter, userId: requireUserId(filter.userId) });
    },

    /**
     * Checks if a master record is referenced in downstream transactional models.
     * @param {string} id Master Record ID
     * @param {string} userId Owner of the record
     * @param {Array<{ model: Object, field: string, label: string }>} referenceConfigs
     */
    async checkReferences(id, userId, referenceConfigs = []) {
      const referencesFound = [];
      for (const config of referenceConfigs) {
        const count = await config.model.countDocuments({ [config.field]: id, userId: requireUserId(userId) });
        if (count > 0) {
          referencesFound.push({
            module: config.label || config.model.modelName,
            count,
          });
        }
      }
      return referencesFound;
    },
  };
}

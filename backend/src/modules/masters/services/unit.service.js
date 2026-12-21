import mongoose from 'mongoose';
import { Unit } from '../models/unit.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { createSafeSearchRegex } from '../../../utils/regex.utils.js';

export const unitService = {
  async getAllUnits(query = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const filter = { userId };
    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.$or = [
          { name: searchRegex },
          { shortName: searchRegex },
        ];
      }
    }
    if (query.isActive !== undefined) {
      filter.isActive = query.isActive === 'true';
    }

    const sort = { name: 1 };
    const units = await Unit.find(filter).sort(sort).lean().exec();
    const total = await Unit.countDocuments(filter);

    return { units, total };
  },

  async getUnitById(id, userId) {
    if (!userId) throw new Error('userId is required');
    const unit = await Unit.findOne({ _id: id, userId }).exec();
    if (!unit) {
      throw new AppError('Unit not found', HTTP_STATUS.NOT_FOUND);
    }
    return unit;
  },

  async createUnit(data, userId) {
    if (!userId) throw new Error('userId is required');
    const nameTrimmed = (data.name || '').trim();
    const existing = await Unit.findOne({ userId, name: nameTrimmed }).exec();
    if (existing) {
      throw new AppError(`Unit with name '${data.name}' already exists`, HTTP_STATUS.CONFLICT);
    }
    return await Unit.create({ ...data, userId, name: nameTrimmed });
  },

  async updateUnit(id, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Unit ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const unit = await Unit.findOne({ _id: id, userId }).exec();
    if (!unit) {
      throw new AppError('Unit not found', HTTP_STATUS.NOT_FOUND);
    }

    const ALLOWED_FIELDS = ['name', 'shortName', 'allowDecimals', 'isActive'];
    const disallowed = Object.keys(data).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in unit update: ${disallowed.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    if (data.name !== undefined) {
      const trimmedName = String(data.name).trim();
      if (!trimmedName) throw new AppError('Unit name cannot be empty', HTTP_STATUS.BAD_REQUEST);
      if (trimmedName.toLowerCase() !== unit.name.toLowerCase()) {
        const existing = await Unit.findOne({ _id: { $ne: id }, userId, name: trimmedName }).exec();
        if (existing) {
          throw new AppError(`Unit with name '${trimmedName}' already exists`, HTTP_STATUS.CONFLICT);
        }
      }
      payload.name = trimmedName;
    }
    if (data.shortName !== undefined) {
      const trimmedShort = String(data.shortName).trim();
      if (!trimmedShort) throw new AppError('Short name cannot be empty', HTTP_STATUS.BAD_REQUEST);
      payload.shortName = trimmedShort;
    }
    if (data.allowDecimals !== undefined) payload.allowDecimals = Boolean(data.allowDecimals);
    if (data.isActive !== undefined) payload.isActive = Boolean(data.isActive);

    if (Object.keys(payload).length === 0) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    return await Unit.findOneAndUpdate({ _id: id, userId }, { $set: payload }, { returnDocument: 'after' }).exec();
  },

  async deactivateUnit(id, userId) {
    if (!userId) throw new Error('userId is required');
    const unit = await Unit.findOneAndUpdate({ _id: id, userId }, { isActive: false }, { returnDocument: 'after' }).exec();
    if (!unit) throw new AppError('Unit not found', HTTP_STATUS.NOT_FOUND);
    return unit;
  },

  async restoreUnit(id, userId) {
    if (!userId) throw new Error('userId is required');
    const unit = await Unit.findOneAndUpdate({ _id: id, userId }, { isActive: true }, { returnDocument: 'after' }).exec();
    if (!unit) throw new AppError('Unit not found', HTTP_STATUS.NOT_FOUND);
    return unit;
  },
};

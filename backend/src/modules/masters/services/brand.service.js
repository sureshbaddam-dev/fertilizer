import mongoose from 'mongoose';
import { Brand } from '../models/brand.model.js';
import { Company } from '../models/company.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';
import { createSafeSearchRegex, createSafeExactRegex } from '../../../utils/regex.utils.js';

const assertOwnCompany = async (companyId, userId) => {
  if (!companyId) return;
  const isOwn = mongoose.isValidObjectId(companyId) && (await Company.exists({ _id: companyId, userId }));
  if (!isOwn) {
    throw new AppError('Selected Company not found or access denied', HTTP_STATUS.BAD_REQUEST);
  }
};

export const brandService = {
  async getAllBrands(queryParams = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const filter = { userId };

    if (queryParams.search) {
      const searchRegex = createSafeSearchRegex(queryParams.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.name = searchRegex;
      }
    }

    if (queryParams.isActive !== undefined) {
      filter.isActive = queryParams.isActive === 'true' || queryParams.isActive === true;
    }

    const brands = await Brand.find(filter).sort({ name: 1 }).lean().exec();
    const companies = await Company.find(filter).sort({ name: 1 }).lean().exec();

    const combinedMap = new Map();
    brands.forEach((b) => combinedMap.set(b._id.toString(), b));
    companies.forEach((c) => {
      if (!combinedMap.has(c._id.toString())) {
        combinedMap.set(c._id.toString(), c);
      }
    });

    const combinedBrands = Array.from(combinedMap.values());
    return { brands: combinedBrands, total: combinedBrands.length };
  },

  async getBrandById(id, userId) {
    if (!userId) throw new Error('userId is required');
    const brand = await Brand.findOne({ _id: id, userId }).exec();
    if (!brand) {
      throw new AppError('Brand not found', HTTP_STATUS.NOT_FOUND);
    }
    return brand;
  },

  async createBrand(brandData, userId) {
    if (!userId) throw new Error('userId is required');
    const brandNameRegex = createSafeExactRegex(brandData.name, 'i', 100, 'Brand name');
    const existing = await Brand.findOne({
      userId,
      name: brandNameRegex,
    }).exec();

    if (existing) {
      throw new AppError('Brand with this name already exists', HTTP_STATUS.CONFLICT);
    }

    await assertOwnCompany(brandData.companyId, userId);
    const brand = await Brand.create({ ...brandData, userId });
    logger.info(`Brand created: ${brand.name}`);
    return brand;
  },

  async updateBrand(id, updateData, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Brand ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if (!updateData || typeof updateData !== 'object' || Array.isArray(updateData)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const brand = await Brand.findOne({ _id: id, userId }).exec();
    if (!brand) {
      throw new AppError('Brand not found', HTTP_STATUS.NOT_FOUND);
    }

    const ALLOWED_FIELDS = ['name', 'description', 'logo', 'logoUrl', 'companyId', 'isActive'];
    const disallowed = Object.keys(updateData).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in brand update: ${disallowed.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    if (updateData.name !== undefined) {
      const trimmedName = String(updateData.name).trim();
      if (!trimmedName) throw new AppError('Brand name cannot be empty', HTTP_STATUS.BAD_REQUEST);
      if (trimmedName.toLowerCase() !== brand.name.toLowerCase()) {
        const brandNameRegex = createSafeExactRegex(trimmedName, 'i', 100, 'Brand name');
        const existing = await Brand.findOne({
          userId,
          _id: { $ne: id },
          name: brandNameRegex,
        }).exec();

        if (existing) {
          throw new AppError('Another Brand with this name already exists', HTTP_STATUS.CONFLICT);
        }
      }
      payload.name = trimmedName;
    }
    if (updateData.description !== undefined) payload.description = String(updateData.description).trim();
    if (updateData.logo !== undefined || updateData.logoUrl !== undefined) {
      payload.logo = String(updateData.logo || updateData.logoUrl || '').trim();
    }
    if (updateData.companyId !== undefined) {
      await assertOwnCompany(updateData.companyId, userId);
      payload.companyId = updateData.companyId || null;
    }
    if (updateData.isActive !== undefined) payload.isActive = Boolean(updateData.isActive);

    if (Object.keys(payload).length === 0) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    const updated = await Brand.findOneAndUpdate({ _id: id, userId }, { $set: payload }, { returnDocument: 'after' }).exec();
    logger.info(`Brand updated: ${updated.name}`);
    return updated;
  },

  async deactivateBrand(id, userId) {
    if (!userId) throw new Error('userId is required');
    const brand = await Brand.findOneAndUpdate({ _id: id, userId }, { isActive: false }, { returnDocument: 'after' }).exec();
    if (!brand) {
      throw new AppError('Brand not found', HTTP_STATUS.NOT_FOUND);
    }
    logger.info(`Brand deactivated: ${brand.name}`);
    return brand;
  },

  async restoreBrand(id, userId) {
    if (!userId) throw new Error('userId is required');
    const brand = await Brand.findOneAndUpdate({ _id: id, userId }, { isActive: true }, { returnDocument: 'after' }).exec();
    if (!brand) {
      throw new AppError('Brand not found', HTTP_STATUS.NOT_FOUND);
    }
    logger.info(`Brand restored: ${brand.name}`);
    return brand;
  },
};

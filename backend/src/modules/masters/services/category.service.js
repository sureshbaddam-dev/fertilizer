import mongoose from 'mongoose';
import { Category } from '../models/category.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { createSafeSearchRegex, createSafeExactRegex } from '../../../utils/regex.utils.js';

function slugify(text) {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]+/g, '')
    .replace(/--+/g, '-');
}

export const categoryService = {
  async getAllCategories(query = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const filter = { userId };
    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.name = searchRegex;
      }
    }
    if (query.isActive !== undefined) {
      filter.isActive = query.isActive === 'true' || query.isActive === true;
    }

    const sort = { name: 1 };
    const categories = await Category.find(filter).sort(sort).lean().exec();

    // Case-insensitive deduplication by category name
    const uniqueMap = new Map();
    categories.forEach((cat) => {
      const key = (cat.name || '').trim().toLowerCase();
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, cat);
      }
    });

    const uniqueCategories = Array.from(uniqueMap.values());
    return { categories: uniqueCategories, total: uniqueCategories.length };
  },

  async getCategoryById(id, userId) {
    if (!userId) throw new Error('userId is required');
    const category = await Category.findOne({ _id: id, userId }).exec();
    if (!category) {
      throw new AppError('Category not found', HTTP_STATUS.NOT_FOUND);
    }
    return category;
  },

  async createCategory(data, userId) {
    if (!userId) throw new Error('userId is required');
    const rawName = (data.name || '').trim();
    const catNameRegex = createSafeExactRegex(rawName, 'i', 100, 'Category name');
    const existing = await Category.findOne({
      userId,
      name: catNameRegex,
    }).exec();

    if (existing) {
      throw new AppError(`Category with name '${data.name}' already exists`, HTTP_STATUS.CONFLICT);
    }

    const slug = slugify(data.name);
    return await Category.create({ ...data, userId, name: rawName, slug });
  },

  async updateCategory(id, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Category ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const category = await Category.findOne({ _id: id, userId }).exec();
    if (!category) {
      throw new AppError('Category not found', HTTP_STATUS.NOT_FOUND);
    }

    const ALLOWED_FIELDS = ['name', 'description', 'color', 'icon', 'isActive'];
    const disallowed = Object.keys(data).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in category update: ${disallowed.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    if (data.name !== undefined) {
      const trimmedName = String(data.name).trim();
      if (!trimmedName) throw new AppError('Category name cannot be empty', HTTP_STATUS.BAD_REQUEST);
      if (trimmedName.toLowerCase() !== category.name.toLowerCase()) {
        const catNameRegex = createSafeExactRegex(trimmedName, 'i', 100, 'Category name');
        const existing = await Category.findOne({ _id: { $ne: id }, userId, name: catNameRegex }).exec();
        if (existing) {
          throw new AppError(`Category with name '${trimmedName}' already exists`, HTTP_STATUS.CONFLICT);
        }
        payload.slug = slugify(trimmedName);
      }
      payload.name = trimmedName;
    }
    if (data.description !== undefined) payload.description = String(data.description).trim();
    if (data.color !== undefined) payload.color = String(data.color).trim();
    if (data.icon !== undefined) payload.icon = String(data.icon).trim();
    if (data.isActive !== undefined) payload.isActive = Boolean(data.isActive);

    if (Object.keys(payload).length === 0) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    return await Category.findOneAndUpdate({ _id: id, userId }, { $set: payload }, { returnDocument: 'after' }).exec();
  },

  async deactivateCategory(id, userId) {
    if (!userId) throw new Error('userId is required');
    const category = await Category.findOneAndUpdate({ _id: id, userId }, { isActive: false }, { returnDocument: 'after' }).exec();
    if (!category) throw new AppError('Category not found', HTTP_STATUS.NOT_FOUND);
    return category;
  },

  async restoreCategory(id, userId) {
    if (!userId) throw new Error('userId is required');
    const category = await Category.findOneAndUpdate({ _id: id, userId }, { isActive: true }, { returnDocument: 'after' }).exec();
    if (!category) throw new AppError('Category not found', HTTP_STATUS.NOT_FOUND);
    return category;
  },
};

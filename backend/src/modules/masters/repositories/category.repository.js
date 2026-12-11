import { Category } from '../models/category.model.js';
import { createBaseMasterRepository } from '../../../common/baseMaster.repository.js';
import { requireUserId } from '../../../common/tenantScope.js';
import { createSafeExactRegex } from '../../../utils/regex.utils.js';

const baseRepo = createBaseMasterRepository(Category);

export const categoryRepository = {
  ...baseRepo,

  async findByName(name, userId) {
    const nameRegex = createSafeExactRegex(name, 'i', 100, 'Category name');
    if (!nameRegex) return null;
    return await Category.findOne({ userId: requireUserId(userId), name: nameRegex }).exec();
  },

  async findBySlug(slug, userId) {
    return await Category.findOne({ userId: requireUserId(userId), slug }).exec();
  },
};

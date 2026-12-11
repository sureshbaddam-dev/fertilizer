import mongoose from 'mongoose';
import { ShopDiscount } from '../models/shopDiscount.model.js';
import { logger } from '../../../config/logger.config.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { SHOP_DISCOUNT_APPLICABILITY } from '../../../utils/billCalculation.js';
import { redisService } from '../../../services/redis.service.js';
import { getShopDiscountCacheKey, invalidateShopDiscountCache, SHOP_DISCOUNT_CACHE_TTL } from '../../../utils/shopSettingsCache.utils.js';

const VALID_APPLICABILITY_MODES = Object.values(SHOP_DISCOUNT_APPLICABILITY);
const ALLOWED_FIELDS = [
  'discountType',
  'discountValue',
  'isEnabled',
  'startDate',
  'endDate',
  'applicabilityMode',
  'applicableCategories',
  'notes',
];

/**
 * Validates and parses an optional Shop Discount date in application IST timezone (Asia/Kolkata).
 * Supports empty/null (clears date), YYYY-MM-DD date strings, DD/MM/YYYY | DD-MM-YYYY strings,
 * full ISO timestamps, and Date instances.
 */
function parseOptionalDiscountDate(rawVal, fieldLabel, boundary = 'start') {
  if (rawVal === null || rawVal === '') {
    return null;
  }

  if (rawVal instanceof Date) {
    if (isNaN(rawVal.getTime())) {
      throw new AppError(`Invalid ${fieldLabel}`, HTTP_STATUS.BAD_REQUEST);
    }
    return rawVal;
  }

  if (typeof rawVal !== 'string') {
    throw new AppError(`Invalid ${fieldLabel}`, HTTP_STATUS.BAD_REQUEST);
  }

  const trimmed = rawVal.trim();
  if (!trimmed) {
    return null;
  }

  let year;
  let month;
  let day;

  const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  const dmyMatch = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(trimmed);

  if (ymdMatch) {
    year = parseInt(ymdMatch[1], 10);
    month = parseInt(ymdMatch[2], 10);
    day = parseInt(ymdMatch[3], 10);
  } else if (dmyMatch) {
    day = parseInt(dmyMatch[1], 10);
    month = parseInt(dmyMatch[2], 10);
    year = parseInt(dmyMatch[3], 10);
  }

  if (ymdMatch || dmyMatch) {
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      throw new AppError(`Invalid ${fieldLabel}. Please provide a valid calendar date.`, HTTP_STATUS.BAD_REQUEST);
    }

    const isoDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const timeSuffix = boundary === 'end' ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
    return new Date(`${isoDate}${timeSuffix}`);
  }

  // Only accept full ISO timestamp strings when not in date-only format
  if (!trimmed.includes('T')) {
    throw new AppError(`Invalid ${fieldLabel}. Expected YYYY-MM-DD date format.`, HTTP_STATUS.BAD_REQUEST);
  }

  const parsed = new Date(trimmed);
  if (isNaN(parsed.getTime())) {
    throw new AppError(`Invalid ${fieldLabel}`, HTTP_STATUS.BAD_REQUEST);
  }
  return parsed;
}

export const shopDiscountService = {
  async getShopDiscount(userId) {
    if (!userId) throw new Error('userId is required');
    const cacheKey = getShopDiscountCacheKey(userId);
    try {
      const cached = await redisService.get(cacheKey);
      if (cached && typeof cached === 'object') {
        return cached;
      }
    } catch (_err) {
      // Fallback to DB
    }

    const discount = await ShopDiscount.findOne({ userId }).lean().exec();
    const result = discount
      ? {
          ...discount,
          applicabilityMode: VALID_APPLICABILITY_MODES.includes(discount.applicabilityMode)
            ? discount.applicabilityMode
            : SHOP_DISCOUNT_APPLICABILITY.ALL_PRODUCTS,
          applicableCategories: Array.isArray(discount.applicableCategories) ? discount.applicableCategories : [],
        }
      : {
          userId,
          discountType: 'percentage',
          discountValue: 0,
          isEnabled: false,
          startDate: null,
          endDate: null,
          applicabilityMode: SHOP_DISCOUNT_APPLICABILITY.ALL_PRODUCTS,
          applicableCategories: [],
          notes: '',
        };
    redisService.set(cacheKey, result, SHOP_DISCOUNT_CACHE_TTL).catch(() => {});
    return result;
  },

  async updateShopDiscount(userId, data) {
    if (!userId) throw new Error('userId is required');
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const disallowed = Object.keys(data).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in shop discount update: ${disallowed.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    if (data.discountType !== undefined) {
      if (!['percentage', 'amount', 'fixed'].includes(data.discountType)) {
        throw new AppError('Invalid discountType. Must be percentage or amount', HTTP_STATUS.BAD_REQUEST);
      }
      payload.discountType = data.discountType === 'fixed' ? 'amount' : data.discountType;
    }

    if (data.discountValue !== undefined) {
      if (
        data.discountValue === null ||
        typeof data.discountValue === 'boolean' ||
        (typeof data.discountValue === 'string' && data.discountValue.trim() === '')
      ) {
        throw new AppError('discountValue must be a non-negative number', HTTP_STATUS.BAD_REQUEST);
      }
      const val = Number(data.discountValue);
      if (!Number.isFinite(val) || val < 0) {
        throw new AppError('discountValue must be a non-negative number', HTTP_STATUS.BAD_REQUEST);
      }
      payload.discountValue = val;
    }

    if (data.isEnabled !== undefined) {
      if (typeof data.isEnabled === 'string') {
        const lower = data.isEnabled.trim().toLowerCase();
        if (lower !== 'true' && lower !== 'false') {
          throw new AppError('isEnabled must be a boolean', HTTP_STATUS.BAD_REQUEST);
        }
        payload.isEnabled = lower === 'true';
      } else {
        payload.isEnabled = Boolean(data.isEnabled);
      }
    }

    if (data.startDate !== undefined) {
      payload.startDate = parseOptionalDiscountDate(data.startDate, 'startDate', 'start');
    }

    if (data.endDate !== undefined) {
      payload.endDate = parseOptionalDiscountDate(data.endDate, 'endDate', 'end');
    }

    if (data.applicabilityMode !== undefined) {
      const mode = String(data.applicabilityMode || '').trim();
      if (!VALID_APPLICABILITY_MODES.includes(mode)) {
        throw new AppError(
          `Invalid applicabilityMode. Must be one of: ${VALID_APPLICABILITY_MODES.join(', ')}`,
          HTTP_STATUS.BAD_REQUEST
        );
      }
      payload.applicabilityMode = mode;
    }

    if (data.applicableCategories !== undefined) {
      if (!Array.isArray(data.applicableCategories)) {
        throw new AppError('applicableCategories must be an array of category IDs', HTTP_STATUS.BAD_REQUEST);
      }
      const seen = new Set();
      const cleanedIds = [];
      for (const rawCat of data.applicableCategories) {
        const catIdStr = String(rawCat?._id || rawCat || '').trim();
        if (!catIdStr) continue;
        if (!mongoose.Types.ObjectId.isValid(catIdStr)) {
          throw new AppError(`Invalid category ID in applicableCategories: ${catIdStr}`, HTTP_STATUS.BAD_REQUEST);
        }
        if (!seen.has(catIdStr)) {
          seen.add(catIdStr);
          cleanedIds.push(new mongoose.Types.ObjectId(catIdStr));
        }
      }
      payload.applicableCategories = cleanedIds;
    }

    if (data.notes !== undefined) {
      payload.notes = data.notes === null ? '' : String(data.notes).trim();
    }

    if (Object.keys(payload).length === 0) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    const existing = await ShopDiscount.findOne({ userId }).lean().exec();

    // Require at least one category when applicabilityMode is SELECTED_CATEGORIES
    const effectiveApplicabilityMode = payload.applicabilityMode ?? existing?.applicabilityMode ?? SHOP_DISCOUNT_APPLICABILITY.ALL_PRODUCTS;
    const effectiveCategories = payload.applicableCategories ?? existing?.applicableCategories ?? [];
    if (
      effectiveApplicabilityMode === SHOP_DISCOUNT_APPLICABILITY.SELECTED_CATEGORIES &&
      (!Array.isArray(effectiveCategories) || effectiveCategories.length === 0)
    ) {
      throw new AppError(
        'Please select at least one category when Shop Discount applies to selected categories',
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // Enforce percentage upper bound (0 - 100%)
    const effectiveType = payload.discountType ?? existing?.discountType ?? 'percentage';
    const effectiveValue = payload.discountValue ?? existing?.discountValue ?? 0;
    if ((payload.discountType !== undefined || payload.discountValue !== undefined) && effectiveType === 'percentage' && effectiveValue > 100) {
      throw new AppError('Percentage discount cannot exceed 100%', HTTP_STATUS.BAD_REQUEST);
    }

    // Enforce startDate <= endDate when dates are updated
    if (payload.startDate !== undefined || payload.endDate !== undefined) {
      const effectiveStart = payload.startDate !== undefined ? payload.startDate : (existing?.startDate ? new Date(existing.startDate) : null);
      const effectiveEnd = payload.endDate !== undefined ? payload.endDate : (existing?.endDate ? new Date(existing.endDate) : null);
      if (effectiveStart && effectiveEnd && effectiveStart.getTime() > effectiveEnd.getTime()) {
        throw new AppError('Start date cannot be later than end date', HTTP_STATUS.BAD_REQUEST);
      }
    }

    const discount = await ShopDiscount.findOneAndUpdate(
      { userId },
      { $set: payload },
      { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
    ).exec();

    await invalidateShopDiscountCache(userId);
    logger.info(`Updated user-scoped shop discount settings for user ${userId}`);
    return discount;
  },
};

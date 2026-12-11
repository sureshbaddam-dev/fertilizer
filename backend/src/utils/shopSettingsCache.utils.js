import { ShopSettings } from '../modules/settings/models/shopSettings.model.js';
import { redisService } from '../services/redis.service.js';
import { logger } from '../config/logger.config.js';

const SHOP_SETTINGS_CACHE_TTL = 600;
const SHOP_DISCOUNT_CACHE_TTL = 600;

export const getShopSettingsCacheKey = (userId) => `cache:shop_settings:${String(userId)}`;
export const getShopDiscountCacheKey = (userId) => `cache:shop_discount:${String(userId)}`;

/**
 * Fetches read-only lean ShopSettings with short Redis caching to eliminate repeated
 * prefix and configuration queries across invoice/payment/batch helpers.
 */
export const getCachedShopSettings = async (userId) => {
  if (!userId) return null;
  const cacheKey = getShopSettingsCacheKey(userId);
  try {
    const cached = await redisService.get(cacheKey);
    if (cached && typeof cached === 'object') {
      return cached;
    }
  } catch (_err) {
    // Fall back gracefully to direct DB lookup
  }

  const settings = await ShopSettings.findOne({ userId }).lean().exec();
  if (settings) {
    redisService.set(cacheKey, settings, SHOP_SETTINGS_CACHE_TTL).catch(() => {});
  }
  return settings || null;
};

export const invalidateShopSettingsCache = async (userId) => {
  if (!userId) return;
  await redisService.del(getShopSettingsCacheKey(userId)).catch(() => {});
};

export const invalidateShopDiscountCache = async (userId) => {
  if (!userId) return;
  await redisService.del(getShopDiscountCacheKey(userId)).catch(() => {});
};

/**
 * Extracts the single uppercase alpha prefix letter from a shop's configured name.
 */
export const getShopPrefixLetter = async (userId, fallback = 'V') => {
  let shopName = '';
  try {
    const settings = await getCachedShopSettings(userId);
    shopName = (settings?.shopName || settings?.name || '').trim();
  } catch (err) {
    logger.warn(`Could not fetch ShopSettings for prefix for user ${userId}:`, err);
  }

  if (shopName) {
    const match = shopName.match(/[a-zA-Z]/);
    if (match && match[0]) {
      return match[0].toUpperCase();
    }
  }
  return fallback;
};

export { SHOP_DISCOUNT_CACHE_TTL };


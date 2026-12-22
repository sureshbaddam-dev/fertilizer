import mongoose from 'mongoose';
import { User } from '../../auth/user.model.js';
import { ShopSettings } from '../../settings/models/shopSettings.model.js';
import { UserSubscription } from '../../subscription/userSubscription.model.js';
import { getMerchantUserFilter } from './admin.service.js';
import { createSafeSearchRegex, escapeRegex, sanitizeSearchInput } from '../../../utils/regex.utils.js';

// Finding a shop by name, owner, mobile, e-mail or shop ID. Used wherever an admin picks one shop
// (shop backups, restores, single-shop notifications). Returns only what a picker needs to show.

const MAX_LIMIT = 25;

/** The subscription state shown next to a shop: ACTIVE, DEMO, EXPIRED, PAUSED, CANCELLED or NO_PLAN. */
export const subscriptionStatusOf = (sub, now = new Date()) => {
  if (!sub) return 'NO_PLAN';
  if (['CANCELLED', 'REVOKED'].includes(sub.status)) return 'CANCELLED';
  if (sub.status === 'PAUSED') return 'PAUSED';
  if (sub.status === 'EXPIRED' || (sub.expiryDate && new Date(sub.expiryDate) < now)) return 'EXPIRED';
  if (sub.couponCode === 'DEMO' || sub.subscriptionType === 'DEMO') return 'DEMO';
  return 'ACTIVE';
};

/** "98765 43210", "+91-9876543210" and "9876543210" all search for the same number. */
const phoneDigits = (text) => {
  if (!/^[\d\s()+-]+$/.test(text)) return '';
  const digits = text.replace(/\D/g, '');
  if (digits.length < 3) return '';
  return digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
};

const toShop = (user, shop, sub, now) => ({
  shopId: String(user._id),
  shopName: shop?.shopName || '',
  ownerName: user.ownerName || '',
  mobile: user.mobile || '',
  email: user.email || '',
  isActive: user.isActive !== false,
  subscriptionStatus: subscriptionStatusOf(sub, now),
  subscriptionExpiry: sub?.expiryDate || null,
  label: shop?.shopName || user.ownerName || user.mobile || String(user._id),
});

const attachDetails = async (users) => {
  const ids = users.map((u) => u._id);
  const [shops, subs] = await Promise.all([
    ShopSettings.find({ userId: { $in: ids } }, 'userId shopName').lean(),
    UserSubscription.find({ userId: { $in: ids } }, 'userId status expiryDate couponCode subscriptionType').lean(),
  ]);
  const shopBy = new Map(shops.map((s) => [String(s.userId), s]));
  const subBy = new Map(subs.map((s) => [String(s.userId), s]));
  const now = new Date();
  return users.map((u) => toShop(u, shopBy.get(String(u._id)), subBy.get(String(u._id)), now));
};

export const shopDirectoryService = {
  /**
   * One page of shops matching the search, case-insensitive and partial: shop name, owner name, mobile
   * (digits only, spaces and +91 ignored), e-mail, or the exact shop ID. Without a search: newest first.
   */
  async search({ search = '', page = 1, limit = 10 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const size = Math.min(MAX_LIMIT, Math.max(1, parseInt(limit, 10) || 10));
    const query = { ...getMerchantUserFilter() };
    const text = sanitizeSearchInput(String(search || ''), 100, 'Search');

    if (text) {
      const regex = createSafeSearchRegex(text, 'i', 100, 'Search');
      const or = [{ ownerName: regex }, { email: regex }, { mobile: regex }];
      const digits = phoneDigits(text);
      if (digits) or.push({ mobile: new RegExp(escapeRegex(digits)) });
      if (mongoose.isValidObjectId(text) && /^[a-f\d]{24}$/i.test(text)) or.push({ _id: new mongoose.Types.ObjectId(text) });
      const byShopName = await ShopSettings.find({ shopName: regex }, 'userId').limit(500).lean();
      if (byShopName.length) or.push({ _id: { $in: byShopName.map((s) => s.userId).filter(Boolean) } });
      // The merchant filter may itself limit mobile; both conditions must hold
      query.$and = [{ $or: or }];
    }

    const [total, users] = await Promise.all([
      User.countDocuments(query),
      User.find(query, 'ownerName mobile email isActive createdAt')
        .sort({ createdAt: -1, _id: -1 })
        .skip((pageNum - 1) * size)
        .limit(size)
        .lean(),
    ]);
    return { items: await attachDetails(users), total, page: pageNum, limit: size, totalPages: Math.max(1, Math.ceil(total / size)) };
  },

  /** One shop account by ID, or null when it is not a shop (missing, or an admin). */
  async get(shopId) {
    if (!mongoose.isValidObjectId(shopId)) return null;
    const user = await User.findOne({ _id: shopId, ...getMerchantUserFilter() }, 'ownerName mobile email isActive').lean();
    if (!user) return null;
    const [shop] = await attachDetails([user]);
    return shop;
  },
};

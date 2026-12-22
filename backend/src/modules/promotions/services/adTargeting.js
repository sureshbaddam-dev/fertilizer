import mongoose from 'mongoose';
import { User } from '../../auth/user.model.js';
import { ShopSettings } from '../../settings/models/shopSettings.model.js';
import { UserSubscription } from '../../subscription/userSubscription.model.js';
import { getMerchantUserFilter } from '../../admin/services/admin.service.js';

// Who an advertisement is for. A shop's place always comes from its own saved shop settings (district, mandal,
// village/town), never from a request. Places are typed by shops, so they are compared ignoring letter case,
// dots, commas and extra spaces.

export const normalizePlace = (value) => String(value || '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[.,]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const titleCase = (s) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

/** The shop's place, normalized, from its saved settings. */
export const placeOf = (settings) => ({
  district: normalizePlace(settings?.district),
  mandal: normalizePlace(settings?.mandal),
  town: normalizePlace(settings?.village),
});

/** Registered shop accounts that can receive advertisements: shop accounts (not admins) that are not disabled. */
export const shopAccountFilter = () => ({ ...getMerchantUserFilter(), isActive: { $ne: false } });

export const isShopAccount = async (userId) => Boolean(
  mongoose.isValidObjectId(userId) && await User.exists({ _id: userId, ...shopAccountFilter() })
);

export const shopPlace = async (userId) => placeOf(await ShopSettings.findOne({ userId }, 'district mandal village').lean());

/** Whether the advertisement's targeting includes this shop. */
export const targetsShop = (ad, userId, place) => {
  if (ad.targetMode === 'ALL_SHOPS') return true;
  if (ad.targetMode === 'SHOPS') return (ad.targetShopIds || []).some((id) => String(id) === String(userId));
  if (ad.targetMode === 'LOCATIONS') {
    if (!place?.district) return false; // a shop without a district is reached only by "All shops"
    return (ad.targets || []).some((t) => t.district === place.district
      && (!t.mandal || t.mandal === place.mandal)
      && (!t.town || t.town === place.town));
  }
  return false;
};

/** Every shop account with its place. Shops are few enough to hold (a projection of three short fields). */
const allShopsWithPlaces = async () => {
  const users = await User.find(shopAccountFilter(), '_id').lean();
  const settings = await ShopSettings.find({ userId: { $in: users.map((u) => u._id) } }, 'userId district mandal village').lean();
  const placeBy = new Map(settings.map((s) => [String(s.userId), s]));
  return users.map((u) => ({ userId: u._id, raw: placeBy.get(String(u._id)) || {}, place: placeOf(placeBy.get(String(u._id))) }));
};

const runningPlanShopIds = async (now = new Date()) => new Set(
  (await UserSubscription.find({ status: 'ACTIVE', expiryDate: { $gte: now } }, 'userId').lean()).map((s) => String(s.userId))
);

/** How many shops the targeting reaches now, and how many of them have a running plan (and so open the Dashboard). */
export const countTargetedShops = async (targeting) => {
  const [shops, running] = await Promise.all([allShopsWithPlaces(), runningPlanShopIds()]);
  const matched = shops.filter((s) => targetsShop(targeting, s.userId, s.place));
  const withPlan = matched.filter((s) => running.has(String(s.userId))).length;
  return { matchingShops: matched.length, withRunningPlan: withPlan, shopsWithoutDistrict: shops.filter((s) => !s.place.district).length };
};

/**
 * The places shops have saved, with shop counts: districts, their mandals, and their villages/towns. The admin
 * picks targets from these, so only places that exist in shop data are offered.
 */
export const placeTree = async () => {
  const shops = await allShopsWithPlaces();
  const districts = new Map();
  const labelOf = (key, raw) => (raw && normalizePlace(raw) === key ? String(raw).trim().replace(/\s+/g, ' ') : titleCase(key));
  for (const { raw, place } of shops) {
    if (!place.district) continue;
    const d = districts.get(place.district) || { key: place.district, label: labelOf(place.district, raw.district), shops: 0, mandals: new Map(), towns: new Map() };
    d.shops += 1;
    if (place.mandal) {
      const m = d.mandals.get(place.mandal) || { key: place.mandal, label: labelOf(place.mandal, raw.mandal), shops: 0 };
      m.shops += 1;
      d.mandals.set(place.mandal, m);
    }
    if (place.town) {
      const t = d.towns.get(place.town) || { key: place.town, label: labelOf(place.town, raw.village), mandal: place.mandal, shops: 0 };
      t.shops += 1;
      d.towns.set(place.town, t);
    }
    districts.set(place.district, d);
  }
  const byLabel = (a, b) => a.label.localeCompare(b.label);
  return {
    totalShops: shops.length,
    shopsWithoutDistrict: shops.filter((s) => !s.place.district).length,
    districts: [...districts.values()].sort(byLabel).map((d) => ({
      key: d.key, label: d.label, shops: d.shops,
      mandals: [...d.mandals.values()].sort(byLabel),
      towns: [...d.towns.values()].sort(byLabel),
    })),
  };
};

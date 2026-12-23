import mongoose from 'mongoose';
import { Advertisement } from '../models/advertisement.model.js';
import { AdDelivery } from '../models/adDelivery.model.js';
import { AdPopupGap } from '../models/adPopup.model.js';
import { AdOccurrence } from '../models/adOccurrence.model.js';
import { shopPlace, targetsShop } from './adTargeting.js';
import { openOccurrence, OCCURRENCE_KEY, POPUP_GAP_MINUTES } from './adSchedule.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

// Shop side of advertisements. Every call works on the signed-in shop only: its place is read from its saved
// settings, and it only ever sees, and records activity for, advertisements that target it.
//
// Popups are delivered live: an open website tab asks every 35-55 seconds (POST /promotions/popup), so a campaign
// activated while a shop has VEDIXA open reaches it without signing in again. For one shop:
//   - one popup at a time, and at least 30 minutes between any two popups, from any campaigns (AdPopupGap);
//   - a once-per-shop campaign (ONCE, every campaign saved before scheduling existed) pops up once, ever: never again
//     after it was displayed or closed;
//   - a scheduled campaign pops up at its daily times, each time once, only while that time's window is open (never
//     later as a catch-up), on its weekdays, up to its daily limit; a due time that has to wait (the 30-minute gap,
//     or the shop is busy) is recorded with the reason, and counts as missed for that reason if its window closes
//     first.
// When several campaigns are due: higher priority first, then the one whose window closes sooner, then fair share.

export const POPUP_GAP_MS = POPUP_GAP_MINUTES * 60 * 1000;
const VISIT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const RUNNING_CACHE_MS = 20 * 1000;

const unavailable = () => new AppError('This promotion is not available.', HTTP_STATUS.NOT_FOUND);

let clock = () => new Date();
let activeCache = { at: 0, ads: null };
/** Forget the cached list of active campaigns (called whenever an admin creates, edits, activates, pauses or ends one). */
export const invalidateRunningAds = () => { activeCache = { at: 0, ads: null }; };
/** The time advertisements are delivered and counted by (the real clock, except in tests). */
export const promotionNow = () => clock();
/** For tests: the time the shop side works with. Pass null for the real clock. */
export const setPromotionClock = (fn) => { clock = fn || (() => new Date()); invalidateRunningAds(); };

// Every tab of every shop asks twice a minute, so the active campaigns are read from the database at most every
// 20 seconds per server (start and end dates are still checked on every request).
const activeAds = async () => {
  if (activeCache.ads && Date.now() - activeCache.at < RUNNING_CACHE_MS) return activeCache.ads;
  const ads = await Advertisement.find({ status: 'ACTIVE' }, '-history -createdBy -updatedBy').lean();
  activeCache = { at: Date.now(), ads };
  return ads;
};

export const modeOf = (ad) => (ad.deliveryMode === 'SCHEDULED' && ad.schedule?.slots?.length ? 'SCHEDULED' : 'ONCE');

const toShopView = (ad, delivery = null, occurrence = null, now = clock()) => ({
  id: String(ad._id),
  title: ad.title,
  description: ad.description || '',
  companyName: ad.companyName,
  productName: ad.productName || '',
  offerDetails: ad.offerDetails || '',
  detailsUrl: ad.detailsUrl || '',
  imageUrl: ad.image?.url || '',
  videoUrl: ad.video?.url || '',
  startAt: ad.startAt,
  endAt: ad.endAt,
  viewed: Boolean(delivery?.viewedAt),
  // A scheduled popup: which time it is for, and how long its window is still open (the tab never shows it later)
  ...(occurrence ? { occurrenceKey: occurrence.key, msLeftInWindow: Math.max(0, occurrence.closesAt.getTime() - now.getTime()) } : {}),
});

/** Advertisements running now that target this shop, within their shop limit. */
const eligibleFor = async (userId, now = clock()) => {
  const running = (await activeAds()).filter((ad) => new Date(ad.startAt) <= now && new Date(ad.endAt) > now);
  if (!running.length) return { ads: [], place: null, deliveries: new Map() };
  const place = await shopPlace(userId);
  const targeted = running.filter((ad) => targetsShop(ad, userId, place));
  const deliveries = new Map((await AdDelivery.find({ userId, adId: { $in: targeted.map((a) => a._id) } }).lean())
    .map((d) => [String(d.adId), d]));
  const ads = [];
  for (const ad of targeted) {
    // A limited campaign takes new shops only while it is under its limit
    if (ad.maxShops > 0 && !deliveries.has(String(ad._id))
      && await AdDelivery.countDocuments({ adId: ad._id }) >= ad.maxShops) continue;
    ads.push(ad);
  }
  return { ads, place, deliveries };
};

/** Records (once) that the shop received the advertisement, with its district for the figures. */
const markDelivered = (adId, userId, place, extra = {}) => AdDelivery.updateOne(
  { adId, userId },
  { $setOnInsert: { deliveredAt: clock(), district: place?.district || '' }, ...(Object.keys(extra).length ? { $set: extra } : {}) },
  { upsert: true }
).catch((err) => { if (err?.code !== 11000) throw err; });

/**
 * The order in which advertisements get a shop's popup, fixed for the same data: higher priority first; then the
 * scheduled time whose window closes sooner (it cannot wait as long); then the campaign that has reached the smallest
 * share of its targeted shops (so one advertiser is not always first); then the one that started first; then by ID.
 */
export const popupOrder = (ads, reached, closesAt = new Map()) => [...ads].sort((a, b) => {
  if (b.priority !== a.priority) return b.priority - a.priority;
  const ends = (ad) => closesAt.get(String(ad._id)) ?? Infinity;
  if (ends(a) !== ends(b)) return ends(a) - ends(b);
  const share = (ad) => (reached.get(String(ad._id)) || 0) / Math.max(1, ad.targetedShopsAtActivation || 1);
  if (share(a) !== share(b)) return share(a) - share(b);
  const t = new Date(a.startAt) - new Date(b.startAt);
  if (t !== 0) return t;
  return String(a._id).localeCompare(String(b._id));
});

/**
 * Takes the shop's popup turn if its last popup, from any campaign, was at least 30 minutes ago. Atomic for one
 * shop, so two tabs at the same moment cannot both get one. The turn records the visit, the advertisement and the
 * scheduled time, so a parallel request of the same visit is given the same turn instead of being refused.
 * Returns { adId, occurrenceKey } of the turn this visit holds, or null when it is too soon.
 */
const claimPopupTurn = async (userId, visitId, adId, occurrenceKey, now) => {
  const cutoff = new Date(now.getTime() - POPUP_GAP_MS);
  const set = { lastPopupAt: now, visitId, adId, occurrenceKey };
  if (await AdPopupGap.findOneAndUpdate({ userId, lastPopupAt: { $lte: cutoff } }, { $set: set })) return { adId, occurrenceKey };
  if (!(await AdPopupGap.exists({ userId }))) {
    try {
      await AdPopupGap.create({ userId, ...set });
      return { adId, occurrenceKey };
    } catch (err) {
      if (err?.code !== 11000) throw err; // someone took the first turn at the same moment: this visit or another tab
    }
  }
  const held = await AdPopupGap.findOne({ userId, visitId, lastPopupAt: { $gt: cutoff } }, 'adId occurrenceKey').lean();
  return held ? { adId: held.adId, occurrenceKey: held.occurrenceKey || '' } : null;
};

const occurrenceId = (adId, userId, occ) => ({ adId, userId, occurrenceKey: occ.key });
const occurrenceFields = (occ, place) => ({
  localDate: occ.localDate, slot: occ.slot, windowClosesAt: occ.closesAt, district: place?.district || '', createdAt: clock(),
});

/** A due time that has to wait, and why. Never changes one that was already given, shown or missed. */
const markPending = async (adId, userId, occ, reason, place) => {
  try {
    await AdOccurrence.updateOne(
      { ...occurrenceId(adId, userId, occ), status: 'PENDING' },
      { $set: { reason }, $setOnInsert: occurrenceFields(occ, place) },
      { upsert: true }
    );
  } catch (err) {
    if (err?.code !== 11000) throw err; // it was given or missed meanwhile
  }
};

/** A due time that can never be shown (the shop already had the campaign's daily limit that day). */
const markMissed = async (adId, userId, occ, reason, place) => {
  const res = await AdOccurrence.updateOne({ ...occurrenceId(adId, userId, occ), status: 'PENDING' }, { $set: { status: 'MISSED', reason } });
  if (res.matchedCount) return;
  try {
    await AdOccurrence.create({ ...occurrenceId(adId, userId, occ), ...occurrenceFields(occ, place), status: 'MISSED', reason });
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }
};

/**
 * Gives the scheduled time to this visit (the caller holds the shop's turn, so no other tab can at this moment).
 * A time given earlier to a tab that never displayed it may be given again while its window is open.
 */
const grantOccurrence = async (adId, userId, occ, visitId, now, place) => {
  const set = { status: 'GRANTED', reason: null, visitId, grantedAt: now };
  const grantable = { ...occurrenceId(adId, userId, occ), status: { $in: ['PENDING', 'GRANTED'] }, viewedAt: null, dismissedAt: null };
  const res = await AdOccurrence.updateOne(grantable, { $set: set });
  if (res.matchedCount) return true;
  try {
    await AdOccurrence.create({ ...occurrenceId(adId, userId, occ), ...occurrenceFields(occ, place), ...set });
    return true;
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }
  // Another request (for example a busy tab recording the time as waiting) created the row between the two
  // steps above. A waiting row can still be given, so try once more; a shown, closed or missed one cannot.
  const retry = await AdOccurrence.updateOne(
    { ...occurrenceId(adId, userId, occ), viewedAt: null, dismissedAt: null, $or: [{ status: 'PENDING' }, { status: 'GRANTED', visitId }] },
    { $set: set }
  );
  if (retry.matchedCount) return true;
  const row = await AdOccurrence.findOne(occurrenceId(adId, userId, occ), 'status visitId').lean();
  return row?.status === 'GRANTED' && row.visitId === visitId; // created at this moment by a parallel request of this visit
};

export const promotionService = {
  /** The Promotions section: every advertisement running for this shop, newest first. */
  async list(userId) {
    const { ads, place, deliveries } = await eligibleFor(userId);
    await Promise.all(ads.filter((ad) => !deliveries.has(String(ad._id))).map((ad) => markDelivered(ad._id, userId, place)));
    return ads
      .sort((a, b) => new Date(b.startAt) - new Date(a.startAt) || String(b._id).localeCompare(String(a._id)))
      .map((ad) => toShopView(ad, deliveries.get(String(ad._id))));
  },

  /**
   * The popup this tab should show now, or none. Asked when a page opens and then every 35-55 seconds while the tab
   * is visible. `canShow` is false while the shop is busy (billing open, unsaved work, a payment page): nothing is
   * given then, and due scheduled times are recorded as waiting for that reason. Asking again in the same visit
   * while its popup has not been displayed or closed gives the same popup (a refresh, or two requests at once).
   */
  async popup(userId, visitId, { canShow = true } = {}) {
    const visit = String(visitId || '');
    if (!VISIT_ID.test(visit)) throw new AppError('A visit ID is required.', HTTP_STATUS.BAD_REQUEST);
    const now = clock();

    const { ads, place, deliveries } = await eligibleFor(userId, now);
    if (!ads.length) return { advertisement: null, reason: 'NONE_ELIGIBLE' };

    // The time window open now for each scheduled campaign, and what was recorded for it
    const open = new Map();
    for (const ad of ads) {
      if (modeOf(ad) !== 'SCHEDULED') continue;
      const occ = openOccurrence(ad.schedule, now);
      if (occ) open.set(String(ad._id), occ);
    }
    const rows = new Map(open.size
      ? (await AdOccurrence.find({ userId, $or: [...open].map(([adId, o]) => ({ adId, occurrenceKey: o.key })) }).lean())
        .map((r) => [String(r.adId), r])
      : []);
    const shown = (ad, occ = null) => ({ advertisement: toShopView(ad, deliveries.get(String(ad._id)), occ, now), reason: 'SHOWN' });

    // This visit's popup that has not been displayed or closed yet: the same one again
    const turn = await AdPopupGap.findOne({ userId }).lean();
    if (turn?.visitId === visit && turn.adId) {
      const ad = ads.find((a) => String(a._id) === String(turn.adId));
      if (ad && modeOf(ad) === 'ONCE' && !turn.occurrenceKey) {
        const d = deliveries.get(String(ad._id));
        if (d && !d.viewedAt && !d.dismissedAt) return shown(ad);
      } else if (ad) {
        const occ = open.get(String(ad._id));
        const r = rows.get(String(ad._id));
        if (occ && occ.key === turn.occurrenceKey && r?.status === 'GRANTED' && r.visitId === visit && !r.dismissedAt) return shown(ad, occ);
      }
    }

    // What could pop up now
    const candidates = [];
    for (const ad of ads) {
      const id = String(ad._id);
      if (modeOf(ad) === 'ONCE') {
        const d = deliveries.get(id);
        if (!d?.viewedAt && !d?.dismissedAt) candidates.push(ad);
        continue;
      }
      const occ = open.get(id);
      if (!occ) continue;
      const r = rows.get(id);
      if (r && (r.status === 'VIEWED' || r.status === 'MISSED' || r.dismissedAt)) continue; // this time was used
      const usedToday = await AdOccurrence.countDocuments({
        adId: ad._id, userId, localDate: occ.localDate, occurrenceKey: { $ne: occ.key }, status: { $in: ['GRANTED', 'VIEWED'] },
      });
      if (usedToday >= (ad.schedule.dailyLimit || 1)) {
        await markMissed(ad._id, userId, occ, 'DAILY_LIMIT', place);
        continue;
      }
      candidates.push(ad);
    }
    if (!candidates.length) return { advertisement: null, reason: 'NONE_ELIGIBLE' };
    const dueTimes = candidates.filter((ad) => open.has(String(ad._id)));
    const waitAll = (reason, except = null) => Promise.all(dueTimes
      .filter((ad) => ad !== except)
      .map((ad) => markPending(ad._id, userId, open.get(String(ad._id)), reason, place)));

    if (!canShow) {
      await waitAll('SHOP_BUSY');
      return { advertisement: null, reason: 'SHOP_BUSY' };
    }

    const reached = new Map(await Promise.all(candidates.map(async (ad) => [String(ad._id), await AdDelivery.countDocuments({ adId: ad._id })])));
    const closesAt = new Map([...open].map(([id, o]) => [id, o.closesAt.getTime()]));
    const [chosen] = popupOrder(candidates, reached, closesAt);
    const chosenOcc = open.get(String(chosen._id)) || null;

    const held = await claimPopupTurn(userId, visit, chosen._id, chosenOcc?.key || '', now);
    // The turn this visit holds may be for its earlier popup (already displayed): then it is simply too soon
    const ad = held && candidates.find((a) => String(a._id) === String(held.adId));
    const occ = ad ? open.get(String(ad._id)) || null : null;
    if (!ad || (occ?.key || '') !== (held.occurrenceKey || '')) {
      await waitAll('GAP');
      return { advertisement: null, reason: 'TOO_SOON' };
    }
    if (occ && !(await grantOccurrence(ad._id, userId, occ, visit, now, place))) {
      return { advertisement: null, reason: 'TOO_SOON' };
    }
    await markDelivered(ad._id, userId, place, { popupGrantedAt: now });
    await waitAll('GAP', ad); // the others due now wait for the 30-minute gap
    return shown(ad, occ);
  },

  /** The advertisement was displayed (popup, or opened in the Promotions section). Counted once per shop. */
  async view(userId, adId, via = 'POPUP', occurrenceKey = '') {
    if (!mongoose.isValidObjectId(adId)) throw unavailable();
    const { ads, place } = await eligibleFor(userId);
    if (!ads.some((a) => String(a._id) === String(adId))) throw unavailable();
    await markDelivered(adId, userId, place);
    const now = clock();
    const res = await AdDelivery.updateOne(
      { adId, userId, viewedAt: null },
      { $set: { viewedAt: now, viewedVia: via === 'PROMOTIONS' ? 'PROMOTIONS' : 'POPUP' } }
    );
    if (OCCURRENCE_KEY.test(occurrenceKey)) {
      await AdOccurrence.updateOne({ adId, userId, occurrenceKey, status: 'GRANTED' }, { $set: { status: 'VIEWED', viewedAt: now } });
    }
    return { counted: res.modifiedCount === 1 };
  },

  /** The popup was closed. Only for an advertisement the shop received. */
  async dismiss(userId, adId, occurrenceKey = '') {
    if (!mongoose.isValidObjectId(adId)) throw unavailable();
    const delivered = await AdDelivery.findOne({ adId, userId }, '_id').lean();
    if (!delivered) throw unavailable();
    const now = clock();
    const res = await AdDelivery.updateOne({ _id: delivered._id, dismissedAt: null }, { $set: { dismissedAt: now } });
    if (OCCURRENCE_KEY.test(occurrenceKey)) {
      await AdOccurrence.updateOne(
        { adId, userId, occurrenceKey, status: { $in: ['GRANTED', 'VIEWED'] }, dismissedAt: null },
        { $set: { dismissedAt: now } }
      );
    }
    return { counted: res.modifiedCount === 1 };
  },

  /** View Details was pressed. Counted once per shop; also counts as seen. */
  async click(userId, adId, via = 'POPUP', occurrenceKey = '') {
    if (!mongoose.isValidObjectId(adId)) throw unavailable();
    const { ads, place } = await eligibleFor(userId);
    const ad = ads.find((a) => String(a._id) === String(adId));
    if (!ad) throw unavailable();
    await markDelivered(adId, userId, place);
    const now = clock();
    const res = await AdDelivery.updateOne({ adId, userId, clickedAt: null }, { $set: { clickedAt: now } });
    await AdDelivery.updateOne({ adId, userId, viewedAt: null }, { $set: { viewedAt: now, viewedVia: via === 'PROMOTIONS' ? 'PROMOTIONS' : 'POPUP' } });
    if (OCCURRENCE_KEY.test(occurrenceKey)) {
      const key = { adId, userId, occurrenceKey };
      await AdOccurrence.updateOne({ ...key, status: { $in: ['GRANTED', 'VIEWED'] }, clickedAt: null }, { $set: { clickedAt: now } });
      await AdOccurrence.updateOne({ ...key, status: 'GRANTED' }, { $set: { status: 'VIEWED', viewedAt: now } });
    }
    return { counted: res.modifiedCount === 1, advertisement: toShopView(ad, { viewedAt: now }) };
  },
};

import mongoose from 'mongoose';
import { Advertisement } from '../models/advertisement.model.js';
import { AdDelivery } from '../models/adDelivery.model.js';
import { AdPopupVisit, AdPopupGap } from '../models/adPopup.model.js';
import { shopPlace, targetsShop } from './adTargeting.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

// Shop side of advertisements. Every call works on the signed-in shop only: its place is read from its saved
// settings, and it only ever sees, and records activity for, advertisements that target it.

export const POPUP_GAP_MS = 30 * 60 * 1000;
const VISIT_ID = /^[A-Za-z0-9_-]{8,64}$/;

const unavailable = () => new AppError('This promotion is not available.', HTTP_STATUS.NOT_FOUND);

const toShopView = (ad, delivery = null) => ({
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
});

/** Advertisements running now that target this shop, within their shop limit. */
const eligibleFor = async (userId, now = new Date()) => {
  const running = await Advertisement.find(
    { status: 'ACTIVE', startAt: { $lte: now }, endAt: { $gt: now } },
    '-history -createdBy -updatedBy'
  ).lean();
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
  { $setOnInsert: { deliveredAt: new Date(), district: place?.district || '' }, ...(Object.keys(extra).length ? { $set: extra } : {}) },
  { upsert: true }
).catch((err) => { if (err?.code !== 11000) throw err; });

/**
 * The order in which advertisements get a shop's popup, fixed for the same data: higher priority first; then the
 * campaign that has reached the smallest share of its targeted shops (so one advertiser is not always first);
 * then the one that started first; then by ID.
 */
export const popupOrder = (ads, reached) => [...ads].sort((a, b) => {
  if (b.priority !== a.priority) return b.priority - a.priority;
  const share = (ad) => (reached.get(String(ad._id)) || 0) / Math.max(1, ad.targetedShopsAtActivation || 1);
  if (share(a) !== share(b)) return share(a) - share(b);
  const t = new Date(a.startAt) - new Date(b.startAt);
  if (t !== 0) return t;
  return String(a._id).localeCompare(String(b._id));
});

/**
 * Takes the shop's popup turn for this visit if its last popup was at least the gap ago. Atomic for one shop.
 * The turn records the visit and the advertisement, so a second request of the same visit (a retry, or the
 * page asking twice at once) is given the same turn and the same advertisement instead of being refused.
 * Returns the advertisement ID the turn is for, or null when it is too soon.
 */
const claimPopupTurn = async (userId, visitId, adId, now) => {
  const cutoff = new Date(now.getTime() - POPUP_GAP_MS);
  const ownTurn = async () => (await AdPopupGap.findOne({ userId, visitId }, 'adId').lean())?.adId || null;
  const held = await ownTurn();
  if (held) return held;
  const set = { lastPopupAt: now, visitId, adId };
  if (await AdPopupGap.findOneAndUpdate({ userId, lastPopupAt: { $lte: cutoff } }, { $set: set })) return adId;
  if (await AdPopupGap.exists({ userId })) return ownTurn(); // too soon, unless this visit took it just now
  try {
    await AdPopupGap.create({ userId, ...set });
    return adId;
  } catch (err) {
    if (err?.code === 11000) return ownTurn(); // someone took the turn at the same moment: this visit or another tab
    throw err;
  }
};

const saveVisit = async (userId, visitId, outcome, adId = null) => {
  try {
    await AdPopupVisit.create({ userId, visitId, outcome, adId });
    return null;
  } catch (err) {
    if (err?.code !== 11000) throw err;
    return AdPopupVisit.findOne({ userId, visitId }).lean(); // the same visit asked twice at once
  }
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
   * This visit's popup: at most one advertisement per visit, none within 30 minutes of the shop's last popup,
   * and never one the shop has already seen or closed. Asking again in the same visit gives the same answer.
   */
  async popup(userId, visitId) {
    const visit = String(visitId || '');
    if (!VISIT_ID.test(visit)) throw new AppError('A visit ID is required.', HTTP_STATUS.BAD_REQUEST);
    const now = new Date();

    const decided = await AdPopupVisit.findOne({ userId, visitId: visit }).lean();
    if (decided) return this.sameVisitAnswer(userId, decided);

    const { ads, place, deliveries } = await eligibleFor(userId, now);
    const unseen = ads.filter((ad) => {
      const d = deliveries.get(String(ad._id));
      return !d?.viewedAt && !d?.dismissedAt;
    });
    if (!unseen.length) {
      const other = await saveVisit(userId, visit, 'NONE_ELIGIBLE');
      return other ? this.sameVisitAnswer(userId, other) : { advertisement: null, reason: 'NONE_ELIGIBLE' };
    }
    const reached = new Map(await Promise.all(unseen.map(async (ad) => [String(ad._id), await AdDelivery.countDocuments({ adId: ad._id })])));
    const [chosen] = popupOrder(unseen, reached);

    const turnAdId = await claimPopupTurn(userId, visit, chosen._id, now);
    if (!turnAdId) {
      const other = await saveVisit(userId, visit, 'TOO_SOON');
      return other ? this.sameVisitAnswer(userId, other) : { advertisement: null, reason: 'TOO_SOON' };
    }
    // The same visit asking twice at once shows the advertisement its turn was taken for
    const shown = unseen.find((ad) => String(ad._id) === String(turnAdId));
    if (!shown) return { advertisement: null, reason: 'ALREADY_SHOWN' };
    const other = await saveVisit(userId, visit, 'SHOWN', shown._id);
    if (other && other.outcome !== 'SHOWN') {
      // Recorded as too soon by the other request before this one took the turn: this visit holds the turn now
      await AdPopupVisit.updateOne({ _id: other._id }, { $set: { outcome: 'SHOWN', adId: shown._id } });
    } else if (other) {
      return this.sameVisitAnswer(userId, other);
    }
    await markDelivered(shown._id, userId, place, { popupGrantedAt: now });
    return { advertisement: toShopView(shown, deliveries.get(String(shown._id))), reason: 'SHOWN' };
  },

  /** A repeated request in a decided visit: the same advertisement until it is seen or closed, then nothing. */
  async sameVisitAnswer(userId, decided) {
    if (decided.outcome !== 'SHOWN' || !decided.adId) return { advertisement: null, reason: decided.outcome };
    const { ads, deliveries } = await eligibleFor(userId);
    const ad = ads.find((a) => String(a._id) === String(decided.adId));
    const d = deliveries.get(String(decided.adId));
    if (!ad || d?.viewedAt || d?.dismissedAt) return { advertisement: null, reason: 'ALREADY_SHOWN' };
    return { advertisement: toShopView(ad, d), reason: 'SHOWN' };
  },

  /** The advertisement was displayed (popup, or opened in the Promotions section). Counted once per shop. */
  async view(userId, adId, via = 'POPUP') {
    if (!mongoose.isValidObjectId(adId)) throw unavailable();
    const { ads, place } = await eligibleFor(userId);
    if (!ads.some((a) => String(a._id) === String(adId))) throw unavailable();
    await markDelivered(adId, userId, place);
    const res = await AdDelivery.updateOne(
      { adId, userId, viewedAt: null },
      { $set: { viewedAt: new Date(), viewedVia: via === 'PROMOTIONS' ? 'PROMOTIONS' : 'POPUP' } }
    );
    return { counted: res.modifiedCount === 1 };
  },

  /** The popup was closed. Only for an advertisement the shop received. */
  async dismiss(userId, adId) {
    if (!mongoose.isValidObjectId(adId)) throw unavailable();
    const delivered = await AdDelivery.findOne({ adId, userId }, '_id').lean();
    if (!delivered) throw unavailable();
    const res = await AdDelivery.updateOne({ _id: delivered._id, dismissedAt: null }, { $set: { dismissedAt: new Date() } });
    return { counted: res.modifiedCount === 1 };
  },

  /** View Details was pressed. Counted once per shop; also counts as seen. */
  async click(userId, adId, via = 'POPUP') {
    if (!mongoose.isValidObjectId(adId)) throw unavailable();
    const { ads, place } = await eligibleFor(userId);
    const ad = ads.find((a) => String(a._id) === String(adId));
    if (!ad) throw unavailable();
    await markDelivered(adId, userId, place);
    const now = new Date();
    const res = await AdDelivery.updateOne({ adId, userId, clickedAt: null }, { $set: { clickedAt: now } });
    await AdDelivery.updateOne({ adId, userId, viewedAt: null }, { $set: { viewedAt: now, viewedVia: via === 'PROMOTIONS' ? 'PROMOTIONS' : 'POPUP' } });
    return { counted: res.modifiedCount === 1, advertisement: toShopView(ad, { viewedAt: now }) };
  },
};

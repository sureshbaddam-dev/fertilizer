import mongoose from 'mongoose';
import { Advertisement } from '../models/advertisement.model.js';
import { AdDelivery } from '../models/adDelivery.model.js';
import { mediaStorage } from '../../admin/services/mediaStorage.service.js';
import { shopDirectoryService } from '../../admin/services/shopDirectory.service.js';
import { logAdminAuditAction } from '../../admin/services/admin.service.js';
import { normalizePlace, countTargetedShops, placeTree } from './adTargeting.js';
import { AdOccurrence } from '../models/adOccurrence.model.js';
import { readSchedule, runsOnSomeDay } from './adSchedule.js';
import { invalidateRunningAds, modeOf, promotionNow } from './promotion.service.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

// Admin side of paid advertisements: create, edit, activate, pause, end, and the figures.

const BAD = HTTP_STATUS.BAD_REQUEST;
const LIMITS = { title: 120, description: 2000, companyName: 120, productName: 120, offerDetails: 500, detailsUrl: 500 };
const MAX_TARGETS = 200;
const MAX_TARGET_SHOPS = 50;
const STORAGE_FAILED = 'The image or video could not be stored, so nothing was saved. Media storage is unavailable or not configured; try again later.';

const notFound = () => new AppError('Advertisement not found.', HTTP_STATUS.NOT_FOUND);
const text = (v) => (v === undefined || v === null ? undefined : String(v).trim());
const asBool = (v) => v === true || v === 'true' || v === '1' || v === 'on';
const parseJson = (v, name) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { throw new AppError(`${name} is not readable.`, BAD); }
};

/** What the advertisement is doing now: DRAFT, SCHEDULED, RUNNING, PAUSED, EXPIRED or ENDED. */
export const displayStatus = (ad, now = new Date()) => {
  if (ad.status === 'DRAFT' || ad.status === 'PAUSED' || ad.status === 'ENDED') return ad.status;
  if (now < new Date(ad.startAt)) return 'SCHEDULED';
  if (now >= new Date(ad.endAt)) return 'EXPIRED';
  return 'RUNNING';
};

const isHttpsUrl = (value) => {
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
};

/** Checks the form fields and returns the values to save. `current` is the saved advertisement when editing. */
const readFields = async (body, current = null) => {
  const out = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    const v = text(body[key]);
    if (v === undefined) continue;
    if (v.length > max) throw new AppError(`${key === 'detailsUrl' ? 'The link' : key} can be at most ${max} characters.`, BAD);
    out[key] = v;
  }
  const merged = { ...(current || {}), ...out };
  if (!merged.title) throw new AppError('Enter the advertisement title.', BAD);
  if (!merged.companyName) throw new AppError('Enter the company name.', BAD);
  if (merged.detailsUrl && !isHttpsUrl(merged.detailsUrl)) throw new AppError('The advertiser link must be a full https:// address.', BAD);

  for (const key of ['startAt', 'endAt']) {
    if (body[key] === undefined || body[key] === '') continue;
    const d = new Date(body[key]);
    if (Number.isNaN(d.getTime())) throw new AppError(`The ${key === 'startAt' ? 'start' : 'end'} date is not a valid date.`, BAD);
    out[key] = d;
  }
  const startAt = out.startAt || current?.startAt;
  const endAt = out.endAt || current?.endAt;
  if (!startAt || !endAt) throw new AppError('Choose the start and end dates.', BAD);
  if (new Date(endAt) <= new Date(startAt)) throw new AppError('The end date must be after the start date.', BAD);

  if (body.priority !== undefined && body.priority !== '') {
    const p = Number(body.priority);
    if (!Number.isInteger(p) || p < 1 || p > 10) throw new AppError('Priority must be a whole number from 1 to 10.', BAD);
    out.priority = p;
  }
  if (body.maxShops !== undefined && body.maxShops !== '') {
    const m = Number(body.maxShops);
    if (!Number.isInteger(m) || m < 0 || m > 1000000) throw new AppError('The shop limit must be a whole number (0 for no limit).', BAD);
    out.maxShops = m;
  }

  if (body.targetMode !== undefined) {
    const mode = String(body.targetMode).toUpperCase();
    if (!['ALL_SHOPS', 'LOCATIONS', 'SHOPS'].includes(mode)) throw new AppError('Choose who sees the advertisement.', BAD);
    out.targetMode = mode;
    // One mode only: the other lists are emptied so a location advertisement never also carries shops
    out.targets = [];
    out.targetShopIds = [];
    if (mode === 'LOCATIONS') {
      const raw = parseJson(body.targets, 'The places') || [];
      if (!Array.isArray(raw) || raw.length === 0) throw new AppError('Choose at least one district, mandal or village/town.', BAD);
      if (raw.length > MAX_TARGETS) throw new AppError(`Choose at most ${MAX_TARGETS} places.`, BAD);
      const seen = new Set();
      for (const t of raw) {
        const district = normalizePlace(t?.district);
        const mandal = normalizePlace(t?.mandal);
        const town = normalizePlace(t?.town);
        if (!district) throw new AppError('Every place needs a district.', BAD);
        if ([district, mandal, town].some((v) => v.length > 80)) throw new AppError('A place name is too long.', BAD);
        const key = `${district}|${mandal}|${town}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // The label keeps the names as the admin typed them; matching uses the normalized values
        const typed = (v) => String(v || '').trim().replace(/\s+/g, ' ');
        const fallback = mandal || town
          ? [typed(t?.town), typed(t?.mandal) && `${typed(t.mandal)} mandal`, typed(t?.district)].filter(Boolean).join(', ')
          : `${typed(t?.district)} district (all)`;
        out.targets.push({ district, mandal, town, label: String(typed(t?.label) || fallback).slice(0, 200) });
      }
    } else if (mode === 'SHOPS') {
      const ids = [...new Set((parseJson(body.targetShopIds, 'The shops') || []).map(String))];
      if (ids.length === 0) throw new AppError('Choose at least one shop.', BAD);
      if (ids.length > MAX_TARGET_SHOPS) throw new AppError(`Choose at most ${MAX_TARGET_SHOPS} shops; use places for larger groups.`, BAD);
      for (const id of ids) {
        // Each shop is checked here: an ID that is not a shop account is refused, never sent on
        if (!(await shopDirectoryService.get(id))) throw new AppError('One of the chosen shops does not exist.', BAD);
        out.targetShopIds.push(new mongoose.Types.ObjectId(id));
      }
    }
  } else if (!current) {
    throw new AppError('Choose who sees the advertisement.', BAD);
  }

  // How it is delivered: once per shop (the default, and every advertisement saved before scheduling existed), or
  // at scheduled daily times
  if (body.deliveryMode !== undefined && body.deliveryMode !== '') {
    const mode = String(body.deliveryMode).toUpperCase();
    if (!['ONCE', 'SCHEDULED'].includes(mode)) throw new AppError('Choose how the advertisement is delivered.', BAD);
    out.deliveryMode = mode;
  }
  const mode = out.deliveryMode || (current ? modeOf(current) : 'ONCE');
  if (mode === 'SCHEDULED') {
    const raw = body.schedule !== undefined && body.schedule !== '' ? parseJson(body.schedule, 'The schedule') : current?.schedule;
    const { schedule, error } = readSchedule(raw);
    if (error) throw new AppError(error, BAD);
    if (!runsOnSomeDay(schedule, startAt, endAt)) throw new AppError('The start and end dates include none of the chosen days of the week.', BAD);
    out.schedule = schedule;
  } else if (out.deliveryMode === 'ONCE') {
    out.schedule = null;
  }
  return out;
};

const canRun = (ad, now = new Date()) => {
  if (!ad.image && !ad.video) return 'Add a poster image or a video before activating.';
  if (new Date(ad.endAt) <= now) return 'The end date has passed. Choose a later end date first.';
  if (ad.targetMode === 'LOCATIONS' && !ad.targets?.length) return 'Choose at least one place.';
  if (ad.targetMode === 'SHOPS' && !ad.targetShopIds?.length) return 'Choose at least one shop.';
  return '';
};

const by = (admin) => ({ adminId: admin?._id || null, adminName: admin?.ownerName || '' });
const audit = (admin, req, action, ad, details) => logAdminAuditAction({
  adminId: admin._id, adminName: admin.ownerName, adminRole: admin.role,
  action, targetType: 'ADVERTISEMENT', targetId: String(ad._id), targetName: ad.title, details, req,
});

const targetingOf = (ad) => ({ targetMode: ad.targetMode, targets: ad.targets || [], targetShopIds: ad.targetShopIds || [] });

/**
 * Scheduled times, per time and in total: shown (given to a tab), viewed, clicked, closed, offered but never
 * displayed, missed by reason, and still waiting. A time still waiting when its window closed counts as missed for
 * the reason it was waiting (GAP: another advertisement had been shown to the shop less than 30 minutes earlier;
 * SHOP_BUSY: billing open, unsaved work or a payment page for the whole window). DAILY_LIMIT: the shop had already
 * reached the daily limit. Shops that were not online during a window have no row and are not counted.
 */
const MISS_REASONS = ['GAP', 'SHOP_BUSY', 'DAILY_LIMIT'];
const occurrenceFigures = async (adId, now = promotionNow()) => {
  const closed = { $lte: ['$windowClosesAt', now] };
  const is = (status) => ({ $eq: ['$status', status] });
  const count = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
  const waitingFor = (reason) => ({ $and: [is('PENDING'), { $eq: ['$reason', reason] }, closed] });
  const rows = await AdOccurrence.aggregate([
    { $match: { adId } },
    {
      $group: {
        _id: { date: '$localDate', slot: '$slot' },
        shown: count({ $in: ['$status', ['GRANTED', 'VIEWED']] }),
        viewed: count(is('VIEWED')),
        clicked: count({ $ne: [{ $ifNull: ['$clickedAt', null] }, null] }),
        dismissed: count({ $ne: [{ $ifNull: ['$dismissedAt', null] }, null] }),
        offeredNotSeen: count({ $and: [is('GRANTED'), closed] }),
        missedGap: count(waitingFor('GAP')),
        missedShopBusy: count(waitingFor('SHOP_BUSY')),
        missedDailyLimit: count({ $and: [is('MISSED'), { $eq: ['$reason', 'DAILY_LIMIT'] }] }),
        waiting: count({ $and: [is('PENDING'), { $not: [closed] }] }),
      },
    },
    { $sort: { '_id.date': -1, '_id.slot': -1 } },
  ]);
  const keys = ['shown', 'viewed', 'clicked', 'dismissed', 'offeredNotSeen', 'missedGap', 'missedShopBusy', 'missedDailyLimit', 'waiting'];
  const totals = Object.fromEntries(keys.map((k) => [k, rows.reduce((n, r) => n + r[k], 0)]));
  return {
    totals,
    missedByReason: [
      { reason: MISS_REASONS[0], count: totals.missedGap },
      { reason: MISS_REASONS[1], count: totals.missedShopBusy },
      { reason: MISS_REASONS[2], count: totals.missedDailyLimit },
    ],
    // The latest 60 scheduled times
    byTime: rows.slice(0, 60).map((r) => ({ date: r._id.date, slot: r._id.slot, ...Object.fromEntries(keys.map((k) => [k, r[k]])) })),
  };
};

const figuresFor = async (adIds) => {
  if (!adIds.length) return new Map();
  const rows = await AdDelivery.aggregate([
    { $match: { adId: { $in: adIds } } },
    {
      $group: {
        _id: '$adId',
        delivered: { $sum: 1 },
        views: { $sum: { $cond: [{ $ifNull: ['$viewedAt', false] }, 1, 0] } },
        clicks: { $sum: { $cond: [{ $ifNull: ['$clickedAt', false] }, 1, 0] } },
      },
    },
  ]);
  return new Map(rows.map((r) => [String(r._id), { delivered: r.delivered, views: r.views, clicks: r.clicks }]));
};

const toAdminView = (ad, figures, now = new Date()) => ({
  ...ad,
  deliveryMode: modeOf(ad),
  schedule: modeOf(ad) === 'SCHEDULED' ? ad.schedule : null,
  targetShopIds: (ad.targetShopIds || []).map(String),
  image: ad.image ? { url: ad.image.url, format: ad.image.format, bytes: ad.image.bytes, originalName: ad.image.originalName } : null,
  video: ad.video ? { url: ad.video.url, format: ad.video.format, bytes: ad.video.bytes, originalName: ad.video.originalName } : null,
  displayStatus: displayStatus(ad, now),
  figures: figures || { delivered: 0, views: 0, clicks: 0 },
});

export const advertisementService = {
  displayStatus,

  async list({ page = 1, limit = 20, status = '' } = {}) {
    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const now = new Date();
    const filter = {};
    const s = String(status || '').toUpperCase();
    if (['DRAFT', 'PAUSED', 'ENDED'].includes(s)) filter.status = s;
    if (s === 'RUNNING') Object.assign(filter, { status: 'ACTIVE', startAt: { $lte: now }, endAt: { $gt: now } });
    if (s === 'SCHEDULED') Object.assign(filter, { status: 'ACTIVE', startAt: { $gt: now } });
    if (s === 'EXPIRED') Object.assign(filter, { status: 'ACTIVE', endAt: { $lte: now } });
    const [total, ads] = await Promise.all([
      Advertisement.countDocuments(filter),
      Advertisement.find(filter, '-history').sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
    ]);
    const figures = await figuresFor(ads.map((a) => a._id));
    return { items: ads.map((a) => toAdminView(a, figures.get(String(a._id)), now)), total, page: p, limit: l };
  },

  async get(id) {
    if (!mongoose.isValidObjectId(id)) throw notFound();
    const ad = await Advertisement.findById(id).lean();
    if (!ad) throw notFound();
    const figures = await figuresFor([ad._id]);
    const shops = await Promise.all((ad.targetShopIds || []).map((sid) => shopDirectoryService.get(String(sid))));
    return { ...toAdminView(ad, figures.get(String(ad._id))), targetShops: shops.filter(Boolean) };
  },

  async create(body, media, admin, req) {
    const fields = await readFields(body);
    const files = await mediaStorage.saveAll(media, 'advertisements', STORAGE_FAILED);
    let ad;
    try {
      ad = await Advertisement.create({
        ...fields, ...files, status: 'DRAFT', createdBy: by(admin), updatedBy: by(admin),
        history: [{ action: 'CREATED', adminName: admin.ownerName }],
      });
    } catch (err) {
      await Promise.all(Object.entries(files).map(([kind, f]) => mediaStorage.remove(kind, f.publicId)));
      throw err;
    }
    invalidateRunningAds();
    await audit(admin, req, 'ADVERTISEMENT_CREATED', ad, `Created advertisement "${ad.title}" by ${ad.companyName} (draft).`);
    return this.get(ad._id);
  },

  async update(id, body, media, admin, req) {
    if (!mongoose.isValidObjectId(id)) throw notFound();
    const current = await Advertisement.findById(id).lean();
    if (!current) throw notFound();
    if (current.status === 'ENDED') throw new AppError('An ended advertisement cannot be changed.', BAD);
    const fields = await readFields(body, current);
    if (current.status === 'ACTIVE' && fields.deliveryMode && fields.deliveryMode !== modeOf(current)) {
      throw new AppError('Pause the advertisement to change how it is delivered.', BAD);
    }
    const removing = ['image', 'video'].filter((k) => asBool(body[`remove${k[0].toUpperCase()}${k.slice(1)}`]) && !media?.[k]);
    const files = await mediaStorage.saveAll(media, 'advertisements', STORAGE_FAILED);
    const next = { ...current, ...fields, ...files };
    removing.forEach((k) => { next[k] = null; });
    if (current.status === 'ACTIVE') {
      const why = canRun(next);
      if (why) {
        await Promise.all(Object.entries(files).map(([kind, f]) => mediaStorage.remove(kind, f.publicId)));
        throw new AppError(`${why} (The advertisement is active; pause it to make this change.)`, BAD);
      }
    }
    const set = { ...fields, ...files, updatedBy: by(admin) };
    removing.forEach((k) => { set[k] = null; });
    // Only if nobody changed it meanwhile
    const saved = await Advertisement.findOneAndUpdate(
      { _id: id, updatedAt: current.updatedAt, status: { $ne: 'ENDED' } },
      { $set: set, $push: { history: { action: 'EDITED', adminName: admin.ownerName } } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) {
      await Promise.all(Object.entries(files).map(([kind, f]) => mediaStorage.remove(kind, f.publicId)));
      throw new AppError('The advertisement was changed by someone else. Reload it and try again.', HTTP_STATUS.CONFLICT);
    }
    // Replaced or removed files are deleted from storage only after the change is saved
    for (const k of ['image', 'video']) {
      if ((files[k] || removing.includes(k)) && current[k]?.publicId) await mediaStorage.remove(k, current[k].publicId);
    }
    invalidateRunningAds();
    await audit(admin, req, 'ADVERTISEMENT_EDITED', saved, `Edited advertisement "${saved.title}".`);
    return this.get(id);
  },

  async setStatus(id, action, admin, req) {
    if (!mongoose.isValidObjectId(id)) throw notFound();
    const ad = await Advertisement.findById(id).lean();
    if (!ad) throw notFound();
    const now = new Date();
    const rules = {
      activate: { from: ['DRAFT', 'PAUSED'], to: 'ACTIVE', history: 'ACTIVATED' },
      pause: { from: ['ACTIVE'], to: 'PAUSED', history: 'PAUSED' },
      end: { from: ['DRAFT', 'ACTIVE', 'PAUSED'], to: 'ENDED', history: 'ENDED' },
    }[action];
    if (!rules) throw new AppError('Unknown action.', BAD);
    if (!rules.from.includes(ad.status)) throw new AppError(`A ${ad.status.toLowerCase()} advertisement cannot be ${rules.history.toLowerCase()}.`, BAD);
    const set = { status: rules.to, updatedBy: by(admin) };
    let note = '';
    if (action === 'activate') {
      const why = canRun(ad, now);
      if (why) throw new AppError(why, BAD);
      const { matchingShops } = await countTargetedShops(targetingOf(ad));
      if (!matchingShops) throw new AppError('No shop matches this targeting, so it would reach nobody. Change the places or shops first.', BAD);
      Object.assign(set, { targetedShopsAtActivation: matchingShops, activatedAt: now });
      note = `${matchingShops} shops targeted`;
    }
    if (action === 'end') set.endedAt = now;
    const saved = await Advertisement.findOneAndUpdate(
      { _id: id, status: ad.status },
      { $set: set, $push: { history: { action: rules.history, adminName: admin.ownerName, note } } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw new AppError('The advertisement was changed by someone else. Reload it and try again.', HTTP_STATUS.CONFLICT);
    invalidateRunningAds();
    await audit(admin, req, `ADVERTISEMENT_${rules.history}`, saved, `${rules.history[0]}${rules.history.slice(1).toLowerCase()} advertisement "${saved.title}"${note ? ` (${note})` : ''}.`);
    return this.get(id);
  },

  /** Shops the targeting reaches now, before publishing. */
  async audience(body) {
    const fields = await readFields({ ...body, title: 'x', companyName: 'x', startAt: '2000-01-01', endAt: '2000-01-02' });
    return countTargetedShops({ targetMode: fields.targetMode, targets: fields.targets, targetShopIds: fields.targetShopIds });
  },

  places: () => placeTree(),

  /** The campaign's figures: targeted, delivered, unique views and clicks, and per district. */
  async analytics(id) {
    if (!mongoose.isValidObjectId(id)) throw notFound();
    const ad = await Advertisement.findById(id).lean();
    if (!ad) throw notFound();
    const [targeting, totals, byDistrict] = await Promise.all([
      countTargetedShops(targetingOf(ad)),
      figuresFor([ad._id]),
      AdDelivery.aggregate([
        { $match: { adId: ad._id } },
        {
          $group: {
            _id: '$district',
            delivered: { $sum: 1 },
            views: { $sum: { $cond: [{ $ifNull: ['$viewedAt', false] }, 1, 0] } },
            clicks: { $sum: { $cond: [{ $ifNull: ['$clickedAt', false] }, 1, 0] } },
          },
        },
        { $sort: { views: -1, _id: 1 } },
      ]),
    ]);
    const [popups, dismissed] = await Promise.all([
      AdDelivery.countDocuments({ adId: ad._id, popupGrantedAt: { $ne: null } }),
      AdDelivery.countDocuments({ adId: ad._id, dismissedAt: { $ne: null } }),
    ]);
    const t = totals.get(String(ad._id)) || { delivered: 0, views: 0, clicks: 0 };
    const scheduled = modeOf(ad) === 'SCHEDULED';
    return {
      advertisementId: String(ad._id),
      title: ad.title,
      status: ad.status,
      displayStatus: displayStatus(ad),
      startAt: ad.startAt,
      endAt: ad.endAt,
      targetedNow: targeting.matchingShops,
      targetedWithRunningPlan: targeting.withRunningPlan,
      targetedAtActivation: ad.targetedShopsAtActivation,
      delivered: t.delivered,
      popupsGiven: popups,
      uniqueViews: t.views,
      uniqueClicks: t.clicks,
      dismissed,
      byDistrict: byDistrict.map((r) => ({ district: r._id || '', delivered: r.delivered, views: r.views, clicks: r.clicks })),
      deliveryMode: modeOf(ad),
      schedule: scheduled ? ad.schedule : null,
      scheduledTimes: scheduled ? await occurrenceFigures(ad._id) : null,
      history: ad.history || [],
    };
  },
};

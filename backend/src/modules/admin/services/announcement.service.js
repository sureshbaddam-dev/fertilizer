import mongoose from 'mongoose';
import { Announcement } from '../models/announcement.model.js';
import { AnnouncementRead } from '../models/announcementRead.model.js';
import { AdminNotification } from '../models/adminNotification.model.js';
import { User } from '../../auth/user.model.js';
import { ShopSettings } from '../../settings/models/shopSettings.model.js';
import { PushSubscription } from '../../notifications/models/pushSubscription.model.js';
import { pushNotificationService } from '../../notifications/services/pushNotification.service.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { createSafeSearchRegex } from '../../../utils/regex.utils.js';
import { logger } from '../../../config/logger.config.js';
import { getMerchantUserFilter, logAdminAuditAction } from './admin.service.js';

const BAD = HTTP_STATUS.BAD_REQUEST;
const CATEGORIES = ['SYSTEM_ANNOUNCEMENT', 'MAINTENANCE', 'IMPORTANT', 'PROMOTIONAL', 'GENERAL'];
const EDITABLE = ['DRAFT', 'SCHEDULED', 'UNPUBLISHED'];
const MAX_SELECTED = 500;

const notFound = () => new AppError('Announcement not found.', HTTP_STATUS.NOT_FOUND);
const by = (adminUser) => ({ adminId: adminUser?._id || null, adminName: adminUser?.ownerName || 'Admin' });
const audit = (adminUser, req, action, a, details) => logAdminAuditAction({
  adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
  action, targetType: 'ANNOUNCEMENT', targetId: a._id, targetName: a.title, details, req,
});

const findOr404 = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw notFound();
  const a = await Announcement.findById(id).lean();
  if (!a) throw notFound();
  return a;
};

const text = (value, label, max) => {
  if (typeof value !== 'string' || !value.trim()) throw new AppError(`${label} is required.`, BAD);
  const t = value.trim();
  if (t.length > max) throw new AppError(`${label} can be at most ${max} characters.`, BAD);
  return t;
};

export const announcementService = {
  /** Checks the fields an admin sends; returns only known fields. */
  async parse(body = {}, existing = null) {
    const out = {};
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    if (!existing || has('title')) out.title = text(body.title, 'Title', 120);
    if (!existing || has('message')) out.message = text(body.message, 'Message', 2000);
    if (has('category') || !existing) {
      const category = body.category || 'SYSTEM_ANNOUNCEMENT';
      if (!CATEGORIES.includes(category)) throw new AppError('Unknown category.', BAD);
      out.category = category;
    }
    if (has('audience') || !existing) {
      const audience = body.audience || 'ALL';
      if (!['ALL', 'SELECTED'].includes(audience)) throw new AppError('Audience must be all shops or selected shops.', BAD);
      out.audience = audience;
    }
    const audience = out.audience || existing?.audience;
    if (audience === 'SELECTED') {
      const ids = has('targetUserIds') ? body.targetUserIds : existing?.targetUserIds;
      if (!Array.isArray(ids) || ids.length === 0) throw new AppError('Choose at least one shop.', BAD);
      if (ids.length > MAX_SELECTED) throw new AppError(`Choose at most ${MAX_SELECTED} shops, or send to all shops.`, BAD);
      if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new AppError('One of the chosen shops is not valid.', BAD);
      const unique = [...new Set(ids.map(String))];
      const found = await User.countDocuments({ _id: { $in: unique }, ...getMerchantUserFilter() });
      if (found !== unique.length) throw new AppError('One of the chosen shops does not exist.', BAD);
      out.targetUserIds = unique.map((id) => new mongoose.Types.ObjectId(id));
    } else if (out.audience === 'ALL') {
      out.targetUserIds = [];
    }
    if (has('scheduledAt')) {
      if (body.scheduledAt === null || body.scheduledAt === '') out.scheduledAt = null;
      else {
        const when = new Date(body.scheduledAt);
        if (Number.isNaN(when.getTime())) throw new AppError('The scheduled time is not valid.', BAD);
        if (when.getTime() < Date.now() + 60 * 1000) throw new AppError('Schedule it at least one minute ahead, or publish it now.', BAD);
        out.scheduledAt = when;
      }
    }
    return out;
  },

  async create(body, adminUser, req = null) {
    const data = await this.parse(body);
    const status = data.scheduledAt ? 'SCHEDULED' : 'DRAFT';
    const a = await Announcement.create({
      ...data,
      status,
      createdBy: by(adminUser),
      updatedBy: by(adminUser),
      history: [{ action: status === 'SCHEDULED' ? 'SCHEDULED' : 'CREATED', adminName: by(adminUser).adminName, at: new Date() }],
    });
    await audit(adminUser, req, status === 'SCHEDULED' ? 'ANNOUNCEMENT_SCHEDULED' : 'ANNOUNCEMENT_CREATED', a,
      status === 'SCHEDULED' ? `Scheduled announcement "${a.title}" for ${a.scheduledAt.toISOString()}.` : `Created draft announcement "${a.title}".`);
    return this.get(a._id);
  },

  async update(id, body, adminUser, req = null) {
    const existing = await findOr404(id);
    if (!EDITABLE.includes(existing.status)) {
      throw new AppError('Unpublish the announcement before editing it.', BAD);
    }
    const data = await this.parse(body, existing);
    let status = existing.status;
    if (Object.prototype.hasOwnProperty.call(data, 'scheduledAt')) status = data.scheduledAt ? 'SCHEDULED' : (existing.status === 'SCHEDULED' ? 'DRAFT' : existing.status);
    const updated = await Announcement.findOneAndUpdate(
      { _id: existing._id, status: existing.status },
      {
        $set: { ...data, status, updatedBy: by(adminUser) },
        $push: { history: { action: status === 'SCHEDULED' && existing.status !== 'SCHEDULED' ? 'SCHEDULED' : 'EDITED', adminName: by(adminUser).adminName, at: new Date() } },
      },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw new AppError('The announcement changed meanwhile. Reload and try again.', HTTP_STATUS.CONFLICT);
    await audit(adminUser, req, 'ANNOUNCEMENT_EDITED', updated, `Edited announcement "${updated.title}".`);
    return this.get(updated._id);
  },

  /** Shops an announcement goes to. */
  async recipients(a) {
    if (a.audience === 'SELECTED') return a.targetUserIds.map((id) => ({ _id: id }));
    return User.find(getMerchantUserFilter(), '_id').lean();
  },

  /**
   * Publish: claims the announcement (one caller wins), creates the bell entry and sends browser push.
   * `fromStatuses` limits which states may be published (the scheduler passes SCHEDULED only).
   */
  async publish(id, adminUser = null, req = null, { fromStatuses = ['DRAFT', 'SCHEDULED', 'UNPUBLISHED'], dueBefore = null } = {}) {
    const filter = { _id: id, status: { $in: fromStatuses } };
    if (dueBefore) filter.scheduledAt = { $lte: dueBefore };
    const claimed = await Announcement.findOneAndUpdate(
      filter,
      { $set: { status: 'PUBLISHED', publishedAt: new Date(), unpublishedAt: null } },
      { returnDocument: 'before' }
    ).lean();
    if (!claimed) {
      if (adminUser) {
        const current = await findOr404(id);
        throw new AppError(current.status === 'PUBLISHED' ? 'The announcement is already published.' : 'The announcement cannot be published now.', BAD);
      }
      return null;
    }

    const actor = adminUser ? by(adminUser) : { adminId: claimed.createdBy?.adminId, adminName: claimed.createdBy?.adminName || 'Scheduler' };
    let notification;
    let recipients;
    try {
      recipients = await this.recipients(claimed);
      notification = await AdminNotification.create({
        title: claimed.title,
        message: claimed.message,
        targetAudience: claimed.audience === 'ALL' ? 'ALL_USERS' : 'SELECTED_USERS',
        notificationType: claimed.category,
        type: 'admin_announcement',
        targetUserIds: claimed.audience === 'ALL' ? [] : claimed.targetUserIds,
        sentByAdminId: actor.adminId || claimed.createdBy?.adminId,
        sentByAdminName: actor.adminName,
        deliveredCount: recipients.length,
      });
    } catch (err) {
      // Nothing reached shops: return it to the state it was in
      await Announcement.updateOne({ _id: id, status: 'PUBLISHED' }, { $set: { status: claimed.status, publishedAt: claimed.publishedAt, unpublishedAt: claimed.unpublishedAt } });
      throw err;
    }

    const pushQuery = claimed.audience === 'ALL' ? {} : { userId: { $in: claimed.targetUserIds } };
    const pushDeviceCount = await PushSubscription.countDocuments(pushQuery).catch(() => 0);
    await Announcement.updateOne(
      { _id: id },
      {
        $set: { notificationId: notification._id, recipientCount: recipients.length, pushDeviceCount },
        $push: { history: { action: 'PUBLISHED', adminName: actor.adminName, note: `${recipients.length} shop(s)`, at: new Date() } },
      }
    );
    pushNotificationService.sendPushToAudience(
      claimed.audience === 'ALL' ? 'ALL_USERS' : 'SELECTED_USERS',
      claimed.targetUserIds,
      { title: claimed.title, body: claimed.message, url: '/dashboard' }
    ).catch((err) => logger.error(`Announcement push failed: ${err.message}`));

    if (adminUser) {
      await audit(adminUser, req, 'ANNOUNCEMENT_PUBLISHED', claimed, `Published announcement "${claimed.title}" to ${recipients.length} shop(s).`);
    } else {
      logger.info(`Scheduled announcement ${id} published to ${recipients.length} shop(s)`);
    }
    return this.get(id);
  },

  /** Takes it out of shop bells. Read records and history are kept. */
  async unpublish(id, adminUser, req = null) {
    const a = await findOr404(id);
    const claimed = await Announcement.findOneAndUpdate(
      { _id: a._id, status: 'PUBLISHED' },
      {
        $set: { status: 'UNPUBLISHED', unpublishedAt: new Date() },
        $push: { history: { action: 'UNPUBLISHED', adminName: by(adminUser).adminName, at: new Date() } },
      },
      { returnDocument: 'before' }
    ).lean();
    if (!claimed) throw new AppError('Only a published announcement can be unpublished.', BAD);
    if (claimed.notificationId) await AdminNotification.deleteOne({ _id: claimed.notificationId });
    await audit(adminUser, req, 'ANNOUNCEMENT_UNPUBLISHED', claimed, `Unpublished announcement "${claimed.title}".`);
    return this.get(id);
  },

  /** Publish every scheduled announcement that is due. Safe to run from several servers at once. */
  async publishDue(now = new Date()) {
    const due = await Announcement.find({ status: 'SCHEDULED', scheduledAt: { $lte: now } }, '_id').limit(20).lean();
    let published = 0;
    for (const a of due) {
      try {
        if (await this.publish(a._id, null, null, { fromStatuses: ['SCHEDULED'], dueBefore: now })) published += 1;
      } catch (err) {
        logger.error(`Scheduled announcement ${a._id} could not be published: ${err.message}`);
      }
    }
    return published;
  },

  /** Read counts for published announcements (all their notifications, past and current). */
  async readCounts(items) {
    const ids = items.map((a) => a.notificationId).filter(Boolean);
    if (!ids.length) return new Map();
    const rows = await AnnouncementRead.aggregate([
      { $match: { notificationId: { $in: ids } } },
      { $group: { _id: '$notificationId', count: { $sum: 1 } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), r.count]));
  },

  serialize(a, reads = new Map()) {
    return {
      _id: a._id,
      title: a.title,
      message: a.message,
      category: a.category,
      audience: a.audience,
      targetCount: a.audience === 'SELECTED' ? (a.targetUserIds || []).length : null,
      status: a.status,
      scheduledAt: a.scheduledAt,
      publishedAt: a.publishedAt,
      unpublishedAt: a.unpublishedAt,
      recipientCount: a.recipientCount || 0,
      pushDeviceCount: a.pushDeviceCount || 0,
      readCount: a.notificationId ? reads.get(String(a.notificationId)) || 0 : 0,
      createdBy: a.createdBy?.adminName || '',
      updatedBy: a.updatedBy?.adminName || '',
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    };
  },

  async list(query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
    const filter = {};
    if (query.status) {
      if (!['DRAFT', 'SCHEDULED', 'PUBLISHED', 'UNPUBLISHED'].includes(query.status)) throw new AppError('Unknown status filter.', BAD);
      filter.status = query.status;
    }
    const regex = createSafeSearchRegex(query.search, 'i', 60, 'Search');
    if (regex) filter.$or = [{ title: regex }, { message: regex }];
    const [items, total] = await Promise.all([
      Announcement.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Announcement.countDocuments(filter),
    ]);
    const reads = await this.readCounts(items);
    return { announcements: items.map((a) => this.serialize(a, reads)), pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
  },

  async get(id) {
    const a = await findOr404(id);
    const reads = await this.readCounts([a]);
    let targets = [];
    if (a.audience === 'SELECTED' && a.targetUserIds?.length) {
      const [users, shops] = await Promise.all([
        User.find({ _id: { $in: a.targetUserIds } }, 'ownerName mobile').lean(),
        ShopSettings.find({ userId: { $in: a.targetUserIds } }, 'userId shopName').lean(),
      ]);
      const names = new Map(shops.map((s) => [String(s.userId), s.shopName]));
      targets = users.map((u) => ({ _id: u._id, ownerName: u.ownerName, mobile: u.mobile, shopName: names.get(String(u._id)) || '' }));
    }
    return { ...this.serialize(a, reads), targets, history: (a.history || []).map((h) => ({ action: h.action, adminName: h.adminName, note: h.note, at: h.at })) };
  },

  // ---- Shop side ----

  /** Record that this shop read admin notifications from its bell. Only notifications meant for it count. */
  async markRead(userId, ids) {
    if (!Array.isArray(ids)) throw new AppError('ids must be a list.', BAD);
    const clean = [...new Set(ids.map((id) => String(id).replace(/^admin-/, '')))].filter((id) => mongoose.isValidObjectId(id)).slice(0, 50);
    if (!clean.length) return { recorded: 0 };
    const visible = await AdminNotification.find({
      _id: { $in: clean },
      $or: [{ targetAudience: 'ALL_USERS' }, { targetUserIds: userId }, { recipient: userId }],
    }, '_id').lean();
    let recorded = 0;
    for (const n of visible) {
      const res = await AnnouncementRead.updateOne(
        { notificationId: n._id, userId },
        { $setOnInsert: { notificationId: n._id, userId, readAt: new Date() } },
        { upsert: true }
      );
      recorded += res.upsertedCount || 0;
    }
    return { recorded };
  },
};

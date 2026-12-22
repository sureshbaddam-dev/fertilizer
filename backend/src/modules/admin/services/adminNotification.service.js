import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { AdminNotification } from '../models/adminNotification.model.js';
import { User } from '../../auth/user.model.js';
import { UserSubscription } from '../../subscription/userSubscription.model.js';
import { getMerchantUserFilter, logAdminAuditAction } from './admin.service.js';
import { shopDirectoryService } from './shopDirectory.service.js';
import { pushNotificationService } from '../../notifications/services/pushNotification.service.js';
import { cloudinary } from '../../../config/cloudinary.config.js';
import { envConfig } from '../../../config/env.config.js';
import { uploadToCloudinaryStream } from '../../../utils/cloudinary.utils.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';

const BAD = HTTP_STATUS.BAD_REQUEST;
const DAY = 24 * 60 * 60 * 1000;

export const NOTIFICATION_TYPES = ['SYSTEM_ANNOUNCEMENT', 'SUBSCRIPTION_EXPIRY', 'PAYMENT', 'MAINTENANCE', 'PROMOTIONAL'];
export const AUDIENCES = {
  ALL_USERS: 'All users',
  ACTIVE_SUBSCRIBERS: 'Active subscribers',
  EXPIRING_SOON: 'Subscriptions expiring in 7 days',
  EXPIRED_SUBSCRIPTIONS: 'Expired subscriptions',
  DEMO_USERS: 'Demo users',
  SPECIFIC_USER: 'Individual user',
};
const TITLE_MAX = 120;
const MESSAGE_MAX = 2000;

/** Shop accounts among the given IDs (admins never receive shop notifications). */
const onlyShops = async (ids) => (ids.length
  ? (await User.find({ _id: { $in: ids }, ...getMerchantUserFilter() }, '_id').lean()).map((u) => u._id)
  : []);

/** The shops an audience means right now. */
export const resolveAudience = async (audience, now = new Date()) => {
  const subUsers = async (filter) => onlyShops((await UserSubscription.find(filter, 'userId').lean()).map((s) => s.userId).filter(Boolean));
  switch (audience) {
    case 'ALL_USERS': return (await User.find(getMerchantUserFilter(), '_id').lean()).map((u) => u._id);
    case 'ACTIVE_SUBSCRIBERS': return subUsers({ status: 'ACTIVE', expiryDate: { $gte: now } });
    case 'EXPIRING_SOON': return subUsers({ status: 'ACTIVE', expiryDate: { $gte: now, $lte: new Date(now.getTime() + 7 * DAY) } });
    case 'EXPIRED_SUBSCRIPTIONS': return subUsers({ $or: [{ status: 'EXPIRED' }, { status: 'ACTIVE', expiryDate: { $lt: now } }] });
    case 'DEMO_USERS': return subUsers({ couponCode: 'DEMO' });
    default: return [];
  }
};

// ---- Where promotional files are kept. Cloud storage (Cloudinary) in production; a local folder only in
// development. Tests replace it with setNotificationMediaStorage.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_UPLOADS = path.resolve(__dirname, '../../../../uploads');

const defaultStorage = {
  async save(kind, file) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const name = `notif-${kind}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    const result = await uploadToCloudinaryStream(file.buffer, 'notifications', name, { resourceType: kind });
    return { url: result.secure_url || result.url, publicId: result.public_id || '', format: result.format || ext.replace('.', '') };
  },
  async remove(kind, publicId) {
    if (!publicId) return;
    if (publicId.startsWith('/uploads/')) {
      await fs.unlink(path.join(LOCAL_UPLOADS, publicId.replace('/uploads/', ''))).catch(() => {});
      return;
    }
    if (envConfig.cloudinary.cloudName) await cloudinary.uploader.destroy(publicId, { resource_type: kind }).catch(() => {});
  },
};
let storage = defaultStorage;
/** For tests: where files go. Pass null to go back to the real storage. */
export const setNotificationMediaStorage = (custom) => { storage = custom || defaultStorage; };

const asBool = (v, fallback) => (v === undefined || v === null || v === '' ? fallback : v === true || v === 'true' || v === 'on' || v === '1');

const toView = (n) => ({
  _id: n._id,
  title: n.title,
  message: n.message,
  notificationType: n.notificationType,
  targetAudience: n.targetAudience,
  audienceLabel: AUDIENCES[n.targetAudience] || n.targetAudience,
  recipient: n.targetAudience === 'SPECIFIC_USER'
    ? { shopId: n.recipient || n.targetUserIds?.[0] || null, ...(n.recipientLabel || {}) }
    : null,
  deliveredCount: n.deliveredCount || 0,
  attachments: (n.attachments || []).map(({ kind, url, format, bytes, originalName }) => ({ kind, url, format, bytes, originalName })),
  pushRequested: Boolean(n.pushRequested),
  sentByAdminName: n.sentByAdminName,
  createdAt: n.createdAt,
});

export const adminNotificationService = {
  /**
   * Sends one notification to an audience or to exactly one shop. Media is accepted for promotional
   * notifications only. A repeated request with the same clientRequestId returns the first notification.
   */
  async send(body = {}, media = {}, adminUser, req = null) {
    const title = String(body.title || '').trim();
    const message = String(body.message || '').trim();
    const notificationType = String(body.notificationType || '').trim().toUpperCase();
    const targetAudience = String(body.targetAudience || '').trim().toUpperCase();
    const clientRequestId = String(body.clientRequestId || '').trim().slice(0, 100) || undefined;
    const files = ['image', 'video'].filter((k) => media[k]);

    if (!title) throw new AppError('Enter a notification title.', BAD);
    if (title.length > TITLE_MAX) throw new AppError(`The title can be at most ${TITLE_MAX} characters.`, BAD);
    if (!message) throw new AppError('Enter the message.', BAD);
    if (message.length > MESSAGE_MAX) throw new AppError(`The message can be at most ${MESSAGE_MAX} characters.`, BAD);
    if (!NOTIFICATION_TYPES.includes(notificationType)) throw new AppError('Choose a notification category.', BAD);
    if (!AUDIENCES[targetAudience]) throw new AppError('Choose who receives the notification.', BAD);
    if (files.length && notificationType !== 'PROMOTIONAL') {
      throw new AppError('Images and videos can only be attached to a Promotional Offer.', BAD);
    }

    // An individual notification names exactly one shop; a broadcast names none
    const targetUserId = String(body.targetUserId || '').trim();
    const listed = [].concat(body.targetUserIds || []).filter(Boolean);
    if (listed.length > 1) throw new AppError('An individual notification goes to exactly one shop.', BAD);
    let recipient = null;
    if (targetAudience === 'SPECIFIC_USER') {
      recipient = await shopDirectoryService.get(targetUserId || listed[0]);
      if (!recipient) throw new AppError('Select the shop that should receive this notification.', BAD);
    } else if (targetUserId || listed.length) {
      throw new AppError('A shop is selected, but the audience is not "Individual user". Remove the shop or choose Individual user.', BAD);
    }

    if (clientRequestId) {
      const earlier = await AdminNotification.findOne({ clientRequestId }).lean();
      if (earlier) return { notification: toView(earlier), duplicate: true };
    }

    const recipients = recipient ? [new mongoose.Types.ObjectId(recipient.shopId)] : await resolveAudience(targetAudience);
    if (!recipients.length) throw new AppError('No shop matches this audience right now. Nothing was sent.', BAD);

    // Files first: if storage is unavailable, nothing is sent and the admin sees why
    const attachments = [];
    try {
      for (const kind of files) {
        const file = media[kind];
        const saved = await storage.save(kind, file);
        attachments.push({ kind, url: saved.url, publicId: saved.publicId || '', format: saved.format || '', bytes: file.size || file.buffer?.length || 0, originalName: String(file.originalname || '').slice(0, 200) });
      }
    } catch (err) {
      await Promise.all(attachments.map((a) => storage.remove(a.kind, a.publicId)));
      logger.error(`Notification media upload failed: ${err.message}`);
      // 424 (not 5xx): server errors are shown to admins as a generic message, and this one must be read
      throw new AppError('The image or video could not be stored, so nothing was sent. Media storage is unavailable or not configured; try again later.', 424);
    }

    const sendPush = asBool(body.sendPush, true);
    let notif;
    try {
      notif = await AdminNotification.create({
        title,
        message,
        notificationType,
        type: notificationType.toLowerCase(),
        targetAudience,
        recipient: recipient ? recipients[0] : undefined,
        recipientLabel: recipient ? { shopName: recipient.shopName, ownerName: recipient.ownerName, mobile: recipient.mobile } : undefined,
        targetUserIds: recipients,
        attachments,
        pushRequested: sendPush,
        clientRequestId,
        sentByAdminId: adminUser._id,
        sentByAdminName: adminUser.ownerName || adminUser.username || 'Admin',
        deliveredCount: recipients.length,
      });
    } catch (err) {
      await Promise.all(attachments.map((a) => storage.remove(a.kind, a.publicId)));
      if (err?.code === 11000 && clientRequestId) {
        const earlier = await AdminNotification.findOne({ clientRequestId }).lean();
        if (earlier) return { notification: toView(earlier), duplicate: true };
      }
      throw err;
    }

    const target = recipient ? `shop ${recipient.label} (${recipient.shopId})` : `${AUDIENCES[targetAudience]} (${recipients.length} shops)`;
    await logAdminAuditAction({
      adminId: adminUser._id,
      adminName: adminUser.ownerName || 'Admin',
      adminRole: adminUser.role,
      action: recipient ? 'SEND_NOTIFICATION_SINGLE_USER' : 'SEND_NOTIFICATION',
      targetType: recipient ? 'USER' : 'NOTIFICATION',
      targetId: recipient ? recipient.shopId : notif._id,
      targetName: recipient ? recipient.label : notif.title,
      details: `Sent ${notificationType} notification "${title}" to ${target}${attachments.length ? ` with ${attachments.map((a) => a.kind).join(' and ')}` : ''}${sendPush ? '; browser push requested' : ''}.`,
      req,
    });

    // Browser push only to shops that turned it on, and only when the admin asked for it
    if (sendPush) {
      const payload = { title, body: message, url: '/dashboard' };
      const sending = recipient
        ? pushNotificationService.sendPushToUser(recipients[0], payload)
        : pushNotificationService.sendPushToAudience('SELECTED_USERS', recipients, payload);
      sending.catch(() => {});
    }

    return { notification: toView(notif.toObject()), duplicate: false };
  },

  /** Shops for the individual-recipient picker. */
  searchRecipients(query = {}) {
    return shopDirectoryService.search({ search: query.search, page: query.page, limit: query.limit || 8 });
  },

  /** Sent notifications, newest first, one page at a time. */
  async history({ page = 1, limit = 20, audience = '', type = '' } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const size = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const filter = {};
    if (audience && AUDIENCES[String(audience).toUpperCase()]) filter.targetAudience = String(audience).toUpperCase();
    if (type && NOTIFICATION_TYPES.includes(String(type).toUpperCase())) filter.notificationType = String(type).toUpperCase();
    const [total, items] = await Promise.all([
      AdminNotification.countDocuments(filter),
      AdminNotification.find(filter, '-targetUserIds -clientRequestId').sort({ createdAt: -1, _id: -1 }).skip((pageNum - 1) * size).limit(size).lean(),
    ]);
    return { items: items.map(toView), total, page: pageNum, limit: size, totalPages: Math.max(1, Math.ceil(total / size)) };
  },
};

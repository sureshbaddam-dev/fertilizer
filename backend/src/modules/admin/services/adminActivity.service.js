import mongoose from 'mongoose';
import { AdminLoginEvent } from '../models/adminLoginEvent.model.js';
import { AdminAuditLog } from '../models/adminAuditLog.model.js';
import { User } from '../../auth/user.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { createSafeSearchRegex } from '../../../utils/regex.utils.js';
import { logger } from '../../../config/logger.config.js';
import { findConfiguredAdmin, isConfiguredUsername } from './adminAuth.service.js';

const BAD = HTTP_STATUS.BAD_REQUEST;
const ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin', 'support_admin', 'SUPER_ADMIN', 'ADMIN', 'FINANCE_ADMIN', 'SUPPORT_ADMIN'];
// Keys whose values are never shown, at any depth of an audit entry's old/new values
const SECRET_KEY = /pass(word)?|hash|token|secret|otp|jti|cookie|authorization|api[-_]?key|private|signature|credential|fingerprint/i;

/** "ra*****(9)": enough to recognise a typo, never a full unknown identifier (it could be a mistyped password). */
export const maskIdentifier = (value) => {
  const text = String(value || '').trim();
  if (!text) return '';
  return `${text.slice(0, 2)}${'*'.repeat(Math.min(5, Math.max(1, text.length - 2)))}(${text.length})`;
};

/** A copy with secret-looking keys replaced; long strings shortened. */
export const redactSecrets = (value, depth = 0) => {
  if (depth > 6) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactSecrets(v, depth + 1));
  if (value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof mongoose.Types.ObjectId)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[hidden]' : redactSecrets(v, depth + 1);
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
};

const clientIp = (req) => String(req?.ip || req?.socket?.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 64);

const reasonFor = (err) => {
  const code = err?.statusCode;
  const msg = String(err?.message || '');
  if (code === 401 && /not provisioned/i.test(msg)) return 'NOT_PROVISIONED';
  if (code === 401) return 'INVALID_CREDENTIALS';
  if (code === 403 && /deactivated/i.test(msg)) return 'ACCOUNT_DISABLED';
  if (code === 403) return 'NOT_ADMIN';
  return 'SERVER_ERROR';
};

/** The admin an identifier belongs to (configured username, e-mail or mobile), or null. */
const findAdminByIdentifier = async (identifier) => {
  const raw = String(identifier || '').trim();
  if (!raw || raw.length > 200) return null;
  if (isConfiguredUsername(raw)) {
    const configured = await findConfiguredAdmin();
    return configured ? { _id: configured._id, ownerName: configured.ownerName, role: configured.role, identifier: (process.env.ADMIN_USERNAME || '').trim() } : null;
  }
  const digits = raw.replace(/\D/g, '');
  const mobiles = [raw];
  if (digits.length === 10) mobiles.push(`+91${digits}`, `91${digits}`, digits);
  if (digits.length === 12 && digits.startsWith('91')) mobiles.push(`+91${digits.slice(2)}`, digits.slice(2), digits);
  const user = await User.findOne(
    { role: { $in: ADMIN_ROLES }, $or: [{ email: raw.toLowerCase() }, { mobile: { $in: [...new Set(mobiles)] } }] },
    'ownerName role email mobile'
  ).lean();
  return user ? { ...user, identifier: user.email || user.mobile } : null;
};

const pageParams = (query) => ({
  page: Math.max(1, parseInt(query.page, 10) || 1),
  limit: Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25)),
});

const dateRange = (query) => {
  const range = {};
  for (const [key, op] of [['from', '$gte'], ['to', '$lte']]) {
    if (!query[key]) continue;
    const d = new Date(query[key]);
    if (Number.isNaN(d.getTime())) throw new AppError(`The "${key}" date is not valid.`, BAD);
    range[op] = d;
  }
  return Object.keys(range).length ? range : null;
};

export const adminActivityService = {
  /** Record one sign-in attempt. Never throws: sign-in must not fail because of this record. */
  async recordLogin({ outcome, identifier, user = null, error = null, req = null }) {
    try {
      let admin = user ? { _id: user._id, ownerName: user.ownerName, role: user.role, identifier: user.username || user.email || user.mobile } : null;
      if (!admin) admin = await findAdminByIdentifier(identifier);
      await AdminLoginEvent.create({
        outcome,
        reason: outcome === 'FAILED' ? reasonFor(error) : '',
        adminId: admin?._id || null,
        adminName: admin?.ownerName || '',
        adminRole: String(admin?.role || '').toLowerCase(),
        identifier: admin ? String(admin.identifier || '') : maskIdentifier(identifier),
        ipAddress: clientIp(req),
        userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 300),
      });
    } catch (err) {
      logger.error(`Could not record admin sign-in event: ${err.message}`);
    }
  },

  async listLogins(query = {}) {
    const { page, limit } = pageParams(query);
    const filter = {};
    if (query.outcome) {
      if (!['SUCCESS', 'FAILED'].includes(query.outcome)) throw new AppError('Unknown outcome filter.', BAD);
      filter.outcome = query.outcome;
    }
    if (query.adminId) {
      if (!mongoose.isValidObjectId(query.adminId)) throw new AppError('Unknown admin filter.', BAD);
      filter.adminId = new mongoose.Types.ObjectId(String(query.adminId));
    }
    const regex = createSafeSearchRegex(query.search, 'i', 60, 'Search');
    if (regex) filter.$or = [{ adminName: regex }, { identifier: regex }, { ipAddress: regex }];
    const range = dateRange(query);
    if (range) filter.createdAt = range;

    const [events, total] = await Promise.all([
      AdminLoginEvent.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AdminLoginEvent.countDocuments(filter),
    ]);
    return { events, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
  },

  async listAuditLogs(query = {}) {
    const { page, limit } = pageParams(query);
    const filter = {};
    for (const key of ['action', 'targetType']) {
      if (!query[key]) continue;
      if (typeof query[key] !== 'string' || !/^[A-Z0-9_]{1,60}$/i.test(query[key])) throw new AppError(`Unknown ${key} filter.`, BAD);
      filter[key] = query[key];
    }
    if (query.adminId) {
      if (!mongoose.isValidObjectId(query.adminId)) throw new AppError('Unknown admin filter.', BAD);
      filter.adminId = new mongoose.Types.ObjectId(String(query.adminId));
    }
    const regex = createSafeSearchRegex(query.search, 'i', 60, 'Search');
    if (regex) filter.$or = [{ adminName: regex }, { details: regex }, { targetName: regex }, { action: regex }, { ipAddress: regex }];
    const range = dateRange(query);
    if (range) filter.createdAt = range;

    const [logs, total] = await Promise.all([
      AdminAuditLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AdminAuditLog.countDocuments(filter),
    ]);
    return {
      logs: logs.map((l) => ({
        _id: l._id,
        adminId: l.adminId,
        adminName: l.adminName,
        adminRole: String(l.adminRole || '').toLowerCase(),
        action: l.action,
        targetType: l.targetType,
        targetId: l.targetId,
        targetName: l.targetName,
        details: l.details,
        oldValue: redactSecrets(l.oldValue),
        newValue: redactSecrets(l.newValue),
        ipAddress: String(l.ipAddress || '').split(',')[0].trim(),
        userAgent: String(l.userAgent || '').slice(0, 300),
        createdAt: l.createdAt,
      })),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    };
  },

  /** Figures for the page header and the values for its filter menus. */
  async summary(now = new Date()) {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const [ok, failed, failedIps, actions, targetTypes, admins, lastFailed] = await Promise.all([
      AdminLoginEvent.countDocuments({ outcome: 'SUCCESS', createdAt: { $gte: since } }),
      AdminLoginEvent.countDocuments({ outcome: 'FAILED', createdAt: { $gte: since } }),
      AdminLoginEvent.distinct('ipAddress', { outcome: 'FAILED', createdAt: { $gte: since } }),
      AdminAuditLog.distinct('action'),
      AdminAuditLog.distinct('targetType'),
      User.find({ role: { $in: ADMIN_ROLES } }, 'ownerName role isActive').sort({ ownerName: 1 }).lean(),
      AdminLoginEvent.findOne({ outcome: 'FAILED' }).sort({ createdAt: -1 }).lean(),
    ]);
    return {
      last24h: { successfulSignIns: ok, failedSignIns: failed, failedFromIps: failedIps.filter(Boolean).length },
      lastFailedAt: lastFailed?.createdAt || null,
      actions: actions.sort(),
      targetTypes: targetTypes.sort(),
      admins: admins.map((a) => ({ _id: a._id, name: a.ownerName, role: String(a.role || '').toLowerCase(), isActive: a.isActive !== false })),
    };
  },
};

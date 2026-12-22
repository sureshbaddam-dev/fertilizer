import mongoose from 'mongoose';
import { DemoRequest } from './demoRequest.model.js';
import { User } from '../auth/user.model.js';
import { ShopSettings } from '../settings/models/shopSettings.model.js';
import { AppError } from '../../utils/appError.js';
import { HTTP_STATUS } from '../../common/httpStatuses.js';
import { createSafeSearchRegex } from '../../utils/regex.utils.js';
import { logAdminAuditAction } from '../admin/services/admin.service.js';

const BAD = HTTP_STATUS.BAD_REQUEST;
const NOT_FOUND = () => new AppError('Demo request not found.', HTTP_STATUS.NOT_FOUND);

export const DEMO_STATUSES = ['PENDING', 'CONTACTED', 'SCHEDULED', 'COMPLETED', 'APPROVED', 'REJECTED'];
// Still being handled: a shop with one of these cannot open a second request
export const OPEN_DEMO_STATUSES = ['PENDING', 'CONTACTED', 'SCHEDULED'];
// Statuses an admin sets directly. APPROVED is set only by granting the demo subscription.
const SETTABLE = ['PENDING', 'CONTACTED', 'SCHEDULED', 'COMPLETED', 'REJECTED'];
// Roles that work on demo requests (same as the routes)
export const DEMO_ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin'];

const adminRef = (adminUser) => ({ adminId: adminUser?._id || null, adminName: adminUser?.ownerName || 'Admin' });

const audit = (adminUser, req, action, demo, details, oldValue = null, newValue = null) =>
  logAdminAuditAction({
    adminId: adminUser._id,
    adminName: adminUser.ownerName,
    adminRole: adminUser.role,
    action,
    targetType: 'DEMO_REQUEST',
    targetId: demo._id,
    targetName: demo.shopName || demo.userName,
    details,
    oldValue,
    newValue,
    req,
  });

const findOr404 = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw NOT_FOUND();
  const demo = await DemoRequest.findById(id).lean();
  if (!demo) throw NOT_FOUND();
  return demo;
};

const cleanNote = (value, label = 'Note', { required = false } = {}) => {
  if (value === undefined || value === null) {
    if (required) throw new AppError(`${label} is required.`, BAD);
    return '';
  }
  if (typeof value !== 'string') throw new AppError(`${label} must be text.`, BAD);
  const text = value.trim();
  if (required && !text) throw new AppError(`${label} is required.`, BAD);
  if (text.length > 1000) throw new AppError(`${label} can be at most 1000 characters.`, BAD);
  return text;
};

export const demoRequestService = {
  serialize(d) {
    return {
      _id: d._id,
      userId: d.userId,
      userName: d.userName,
      userMobile: d.userMobile,
      userEmail: d.userEmail || '',
      shopName: d.shopName || '',
      requestedPlan: d.requestedPlan,
      status: d.status,
      assignedTo: d.assignedTo?.adminId ? { adminId: d.assignedTo.adminId, adminName: d.assignedTo.adminName, assignedAt: d.assignedTo.assignedAt } : null,
      scheduledAt: d.scheduledAt || null,
      notes: (d.notes || []).map((n) => ({ _id: n._id, text: n.text, adminName: n.adminName, createdAt: n.createdAt })),
      statusHistory: (d.statusHistory || []).map((h) => ({ from: h.from, to: h.to, note: h.note, adminName: h.adminName, at: h.at })),
      grantedByAdminName: d.grantedByAdminName || '',
      grantedAt: d.grantedAt || null,
      adminNotes: d.adminNotes || '',
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    };
  },

  /** Shop details shown next to a request. Older requests did not store email or shop name. */
  async withShopDetails(items) {
    const ids = [...new Set(items.filter((d) => !d.userEmail || !d.shopName).map((d) => String(d.userId)))];
    if (!ids.length) return items;
    const [users, shops] = await Promise.all([
      User.find({ _id: { $in: ids } }, 'email').lean(),
      ShopSettings.find({ userId: { $in: ids } }, 'userId shopName').lean(),
    ]);
    const emails = new Map(users.map((u) => [String(u._id), u.email || '']));
    const names = new Map(shops.map((s) => [String(s.userId), s.shopName || '']));
    return items.map((d) => ({
      ...d,
      userEmail: d.userEmail || emails.get(String(d.userId)) || '',
      shopName: d.shopName || names.get(String(d.userId)) || '',
    }));
  },

  async list(query = {}, adminUser = null) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
    const filter = {};
    if (query.status) {
      if (query.status === 'open') filter.status = { $in: OPEN_DEMO_STATUSES };
      else if (DEMO_STATUSES.includes(query.status)) filter.status = query.status;
      else throw new AppError('Unknown status filter.', BAD);
    }
    if (query.assigned) {
      if (query.assigned === 'unassigned') filter['assignedTo.adminId'] = null;
      else if (query.assigned === 'me' && adminUser) filter['assignedTo.adminId'] = adminUser._id;
      else if (mongoose.isValidObjectId(query.assigned)) filter['assignedTo.adminId'] = new mongoose.Types.ObjectId(String(query.assigned));
      else throw new AppError('Unknown assignee filter.', BAD);
    }
    const regex = createSafeSearchRegex(query.search, 'i', 60, 'Search');
    if (regex) {
      filter.$or = [{ userName: regex }, { userMobile: regex }, { userEmail: regex }, { shopName: regex }];
    }
    const range = {};
    for (const [key, op] of [['from', '$gte'], ['to', '$lte']]) {
      if (!query[key]) continue;
      const date = new Date(query[key]);
      if (Number.isNaN(date.getTime())) throw new AppError(`The "${key}" date is not valid.`, BAD);
      range[op] = date;
    }
    if (Object.keys(range).length) filter.createdAt = range;

    const sortDir = query.order === 'asc' ? 1 : -1;
    const [items, total, counts] = await Promise.all([
      DemoRequest.find(filter).sort({ createdAt: sortDir, _id: sortDir }).skip((page - 1) * limit).limit(limit).lean(),
      DemoRequest.countDocuments(filter),
      DemoRequest.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);
    const detailed = await this.withShopDetails(items);
    return {
      demoRequests: detailed.map((d) => this.serialize(d)),
      counts: Object.fromEntries(counts.map((c) => [c._id, c.count])),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    };
  },

  async get(id) {
    const [demo] = await this.withShopDetails([await findOr404(id)]);
    return this.serialize(demo);
  },

  async assignees() {
    const admins = await User.find({ role: { $in: DEMO_ADMIN_ROLES }, isActive: { $ne: false } }, 'ownerName role').sort({ ownerName: 1 }).lean();
    return admins.map((a) => ({ _id: a._id, name: a.ownerName, role: a.role }));
  },

  /**
   * Change the status. The update only applies if the status is still the one the admin saw,
   * so two admins working on the same request cannot silently overwrite each other.
   */
  async setStatus(id, body, adminUser, req = null) {
    const demo = await findOr404(id);
    const to = body?.status;
    if (!SETTABLE.includes(to)) throw new AppError('Choose New, Contacted, Scheduled, Completed or Rejected.', BAD);
    // The Admin Panel sends the status it showed; a different current status means someone else changed it
    if (body?.expectedStatus && body.expectedStatus !== demo.status) {
      throw new AppError('Someone else changed this request. Reload and try again.', HTTP_STATUS.CONFLICT);
    }
    if (to === demo.status) throw new AppError('The request already has this status.', BAD);
    if (demo.status === 'APPROVED') throw new AppError('A demo was already granted for this request.', BAD);
    const note = cleanNote(body?.note);

    const set = { status: to };
    if (to === 'SCHEDULED') {
      const when = new Date(body?.scheduledAt);
      if (!body?.scheduledAt || Number.isNaN(when.getTime())) throw new AppError('Choose the date and time of the demo.', BAD);
      set.scheduledAt = when;
    }
    const entry = { from: demo.status, to, note, ...adminRef(adminUser), at: new Date() };
    const updated = await DemoRequest.findOneAndUpdate(
      { _id: demo._id, status: demo.status },
      { $set: set, $push: { statusHistory: entry } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw new AppError('Someone else changed this request. Reload and try again.', HTTP_STATUS.CONFLICT);

    await audit(adminUser, req, 'DEMO_REQUEST_STATUS_CHANGED', demo,
      `Demo request status ${demo.status} → ${to}.`, { status: demo.status }, { status: to, scheduledAt: set.scheduledAt || null });
    return this.get(updated._id);
  },

  async assign(id, body, adminUser, req = null) {
    const demo = await findOr404(id);
    const targetId = body?.adminId;
    let assignedTo = { adminId: null, adminName: '', assignedAt: null };
    if (targetId) {
      if (!mongoose.isValidObjectId(targetId)) throw new AppError('Choose an admin from the list.', BAD);
      const admin = await User.findOne({ _id: targetId, role: { $in: DEMO_ADMIN_ROLES }, isActive: { $ne: false } }, 'ownerName').lean();
      if (!admin) throw new AppError('That admin cannot be assigned demo requests.', BAD);
      assignedTo = { adminId: admin._id, adminName: admin.ownerName, assignedAt: new Date() };
    }
    await DemoRequest.updateOne({ _id: demo._id }, { $set: { assignedTo } });
    await audit(adminUser, req, 'DEMO_REQUEST_ASSIGNED', demo,
      assignedTo.adminId ? `Demo request assigned to ${assignedTo.adminName}.` : 'Demo request unassigned.',
      { assignedTo: demo.assignedTo?.adminName || null }, { assignedTo: assignedTo.adminName || null });
    return this.get(demo._id);
  },

  async addNote(id, body, adminUser, req = null) {
    const demo = await findOr404(id);
    const text = cleanNote(body?.text, 'Note', { required: true });
    await DemoRequest.updateOne(
      { _id: demo._id },
      { $push: { notes: { text, ...adminRef(adminUser), createdAt: new Date() } } }
    );
    // The note text stays on the request; the audit log only records that one was added
    await audit(adminUser, req, 'DEMO_REQUEST_NOTE_ADDED', demo, 'Internal note added to demo request.');
    return this.get(demo._id);
  },
};

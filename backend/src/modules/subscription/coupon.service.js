import mongoose from 'mongoose';
import { Coupon } from './coupon.model.js';
import { CouponUserUsage } from './couponUserUsage.model.js';
import { CouponRedemption } from './couponRedemption.model.js';
import { PaymentOrder } from './paymentOrder.model.js';
import { User } from '../auth/user.model.js';
import { ShopSettings } from '../settings/models/shopSettings.model.js';
import { AppError } from '../../utils/appError.js';
import { HTTP_STATUS } from '../../common/httpStatuses.js';
import { createSafeSearchRegex } from '../../utils/regex.utils.js';
import { logger } from '../../config/logger.config.js';
import { getOrCreateSubscriptionSettings, logAdminAuditAction } from '../admin/services/admin.service.js';

const BAD = HTTP_STATUS.BAD_REQUEST;
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,29}$/;
// An open checkout keeps its coupon use this long; after that the use returns to the pool.
// A late payment for such an order is still counted when it is fulfilled.
export const COUPON_RESERVATION_TTL_MS = 30 * 60 * 1000;
// Online payment needs a positive amount
const MIN_PAYABLE = 1;

const roundMoney = (value) => Math.round(Number(value) * 100) / 100;
export const normalizeCouponCode = (code) => (typeof code === 'string' ? code.trim().toUpperCase() : '');

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

/** Discount for one plan price. Pure; the price must come from the server's plan list. */
export const computeCouponDiscount = (coupon, price) => {
  const base = roundMoney(price);
  let discount;
  if (coupon.discountType === 'PERCENTAGE') {
    discount = Math.round((base * Number(coupon.discountValue)) / 100);
    if (coupon.maxDiscountAmount !== null && coupon.maxDiscountAmount !== undefined) {
      discount = Math.min(discount, Number(coupon.maxDiscountAmount));
    }
  } else {
    discount = Number(coupon.discountValue);
  }
  discount = roundMoney(Math.max(0, Math.min(discount, base - MIN_PAYABLE)));
  return { originalAmount: base, discountAmount: discount, finalAmount: roundMoney(base - discount) };
};

/** Coupon state as the Admin Panel shows it */
export const couponState = (coupon, now = new Date()) => {
  if (!coupon.isActive) return 'INACTIVE';
  if (coupon.validUntil && new Date(coupon.validUntil) < now) return 'EXPIRED';
  if (coupon.startsAt && new Date(coupon.startsAt) > now) return 'SCHEDULED';
  if (coupon.maxUses !== null && coupon.maxUses !== undefined && coupon.usedCount >= coupon.maxUses) return 'EXHAUSTED';
  return 'ACTIVE';
};

const planLabel = (plan) => plan?.name || plan?.code || 'this plan';

/** Throws a clear 400 when the coupon cannot be used for this plan right now. */
const assertCouponUsable = (coupon, plan, now = new Date()) => {
  if (!coupon || !coupon.isActive) {
    throw new AppError('This coupon code is not valid.', BAD);
  }
  if (coupon.startsAt && new Date(coupon.startsAt) > now) {
    throw new AppError('This coupon is not active yet.', BAD);
  }
  if (coupon.validUntil && new Date(coupon.validUntil) < now) {
    throw new AppError('This coupon has expired.', BAD);
  }
  if (coupon.applicablePlanCodes?.length && !coupon.applicablePlanCodes.includes(plan.code)) {
    throw new AppError(`This coupon cannot be used with the ${planLabel(plan)} plan.`, BAD);
  }
  if (coupon.minAmount && Number(plan.price) < Number(coupon.minAmount)) {
    throw new AppError(`This coupon needs a plan of at least ₹${coupon.minAmount}.`, BAD);
  }
};

const ownOpenOrdersFilter = (userId, coupon) => ({
  userId,
  status: 'CREATED',
  $or: [{ couponId: coupon._id }, { couponId: null, couponCode: coupon.code }],
});

export const couponService = {
  // -------------------------------------------------------------------------
  // Reservations
  // -------------------------------------------------------------------------

  /**
   * Release the coupon uses held by an unpaid order. At most once per order:
   * the flags flip to false in one atomic update, and only that caller gives the uses back.
   */
  async releaseOrder(orderQuery) {
    if (!orderQuery) return false;
    const filter = {
      ...(typeof orderQuery === 'string' ? { razorpayOrderId: orderQuery } : orderQuery),
      status: { $nin: ['PAID', 'SUCCESS'] },
      $or: [{ couponReserved: true }, { couponUserReserved: true }],
    };
    const before = await PaymentOrder.findOneAndUpdate(
      filter,
      { $set: { couponReserved: false, couponUserReserved: false } },
      { returnDocument: 'before' }
    );
    if (!before?.couponCode) return false;

    try {
      if (before.couponReserved) {
        await Coupon.updateOne({ code: before.couponCode, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
      }
      if (before.couponUserReserved && before.couponId) {
        await CouponUserUsage.updateOne(
          { couponId: before.couponId, userId: before.userId, usedCount: { $gt: 0 } },
          { $inc: { usedCount: -1 } }
        );
      }
      logger.info(`Released coupon reservation for order ${before.razorpayOrderId || before._id}`);
      return true;
    } catch (err) {
      logger.error(`Failed to release coupon reservation: ${err.message}`);
      return false;
    }
  },

  /** Give back the uses of abandoned checkouts for one coupon. */
  async releaseStaleReservations(coupon, now = Date.now()) {
    const stale = await PaymentOrder.find(
      {
        status: 'CREATED',
        createdAt: { $lt: new Date(now - COUPON_RESERVATION_TTL_MS) },
        $and: [
          { $or: [{ couponId: coupon._id }, { couponCode: coupon.code }] },
          { $or: [{ couponReserved: true }, { couponUserReserved: true }] },
        ],
      },
      '_id'
    ).limit(100).lean();
    for (const order of stale) {
      await this.releaseOrder({ _id: order._id });
    }
    return stale.length;
  },

  /**
   * Price a plan with a coupon for one shop. Checks every rule; reserves nothing.
   * The shop's own unpaid checkouts are not held against it, because starting a new
   * checkout releases them.
   */
  async quote({ userId, code, plan }) {
    const cleanCode = normalizeCouponCode(code);
    if (!cleanCode) throw new AppError('Enter a coupon code.', BAD);
    if (!plan) throw new AppError('Select a subscription plan first.', BAD);

    const coupon = await Coupon.findOne({ code: cleanCode });
    assertCouponUsable(coupon, plan);
    await this.releaseStaleReservations(coupon);

    const ownOpen = userId
      ? await PaymentOrder.find(ownOpenOrdersFilter(userId, coupon), 'couponReserved couponUserReserved').lean()
      : [];
    const ownGlobal = ownOpen.filter((o) => o.couponReserved).length;
    const ownUser = ownOpen.filter((o) => o.couponUserReserved).length;

    const fresh = await Coupon.findById(coupon._id).lean();
    if (fresh.maxUses !== null && fresh.maxUses !== undefined && fresh.usedCount - ownGlobal >= fresh.maxUses) {
      throw new AppError('This coupon has reached its usage limit.', BAD);
    }
    if (userId && fresh.perUserLimit) {
      const usage = await CouponUserUsage.findOne({ couponId: coupon._id, userId }).lean();
      if ((usage?.usedCount || 0) - ownUser >= fresh.perUserLimit) {
        throw new AppError('You have already used this coupon the maximum number of times.', BAD);
      }
    }

    return { coupon: fresh, ...computeCouponDiscount(fresh, plan.price) };
  },

  /**
   * Price and reserve a coupon for a new checkout. Both the shop's use and the global use
   * are taken with conditional atomic updates, so concurrent checkouts cannot pass a limit.
   * Returns the pricing plus the reservation flags for the PaymentOrder.
   */
  async reserveForCheckout({ userId, code, plan }) {
    const cleanCode = normalizeCouponCode(code);
    if (!cleanCode) throw new AppError('Enter a coupon code.', BAD);

    const existing = await Coupon.findOne({ code: cleanCode }, '_id code').lean();
    if (existing) {
      // A new checkout replaces this shop's earlier unpaid ones for the same coupon
      const open = await PaymentOrder.find(ownOpenOrdersFilter(userId, existing), '_id').lean();
      for (const order of open) await this.releaseOrder({ _id: order._id });
    }

    const quoted = await this.quote({ userId, code: cleanCode, plan });
    const { coupon } = quoted;
    const now = new Date();

    let userReserved = false;
    if (coupon.perUserLimit) {
      for (let attempt = 0; attempt < 2 && !userReserved; attempt += 1) {
        try {
          const usage = await CouponUserUsage.findOneAndUpdate(
            { couponId: coupon._id, userId, usedCount: { $lt: coupon.perUserLimit } },
            { $inc: { usedCount: 1 } },
            { upsert: true, returnDocument: 'after' }
          );
          userReserved = Boolean(usage);
        } catch (err) {
          // The record exists and is at the limit, or a concurrent first use created it
          if (err?.code !== 11000) throw err;
          const usage = await CouponUserUsage.findOne({ couponId: coupon._id, userId }).lean();
          if (usage && usage.usedCount >= coupon.perUserLimit) break;
        }
      }
      if (!userReserved) {
        throw new AppError('You have already used this coupon the maximum number of times.', BAD);
      }
    } else {
      await CouponUserUsage.updateOne(
        { couponId: coupon._id, userId },
        { $inc: { usedCount: 1 } },
        { upsert: true }
      );
      userReserved = true;
    }

    const reserved = await Coupon.findOneAndUpdate(
      {
        _id: coupon._id,
        isActive: true,
        $and: [
          { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
          { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] },
          { $or: [{ maxUses: null }, { $expr: { $lt: ['$usedCount', '$maxUses'] } }] },
        ],
      },
      { $inc: { usedCount: 1 } },
      { returnDocument: 'after' }
    );
    if (!reserved) {
      await CouponUserUsage.updateOne(
        { couponId: coupon._id, userId, usedCount: { $gt: 0 } },
        { $inc: { usedCount: -1 } }
      );
      throw new AppError('This coupon has reached its usage limit.', BAD);
    }

    return { ...quoted, couponReserved: true, couponUserReserved: userReserved };
  },

  /** Release the uses taken by reserveForCheckout when no order was saved. */
  async undoCheckoutReservation({ coupon, userId, couponReserved, couponUserReserved }) {
    try {
      if (couponReserved) {
        await Coupon.updateOne({ _id: coupon._id, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
      }
      if (couponUserReserved) {
        await CouponUserUsage.updateOne(
          { couponId: coupon._id, userId, usedCount: { $gt: 0 } },
          { $inc: { usedCount: -1 } }
        );
      }
    } catch (err) {
      logger.error(`Failed to roll back coupon reservation for ${coupon.code}: ${err.message}`);
    }
  },

  /**
   * Called inside payment fulfilment, once per paid order (the call that closes it).
   * Counts uses that were released before the payment arrived, and records the redemption.
   */
  async recordPaidOrder(order, subscription, sessOpt = {}) {
    if (!order?.couponCode) return;
    const coupon = order.couponId
      ? await Coupon.findById(order.couponId, '_id code', sessOpt).lean()
      : await Coupon.findOne({ code: order.couponCode }, '_id code', sessOpt).lean();

    if (!order.couponReserved) {
      await Coupon.updateOne({ code: order.couponCode }, { $inc: { usedCount: 1 } }, sessOpt);
    }
    if (!order.couponUserReserved && coupon) {
      await CouponUserUsage.updateOne(
        { couponId: coupon._id, userId: order.userId },
        { $inc: { usedCount: 1 } },
        { ...sessOpt, upsert: true }
      );
    }
    await CouponRedemption.updateOne(
      { paymentOrderId: order._id },
      {
        $setOnInsert: {
          couponId: coupon?._id || null,
          code: order.couponCode,
          userId: order.userId,
          paymentOrderId: order._id,
          razorpayOrderId: order.razorpayOrderId,
          subscriptionId: subscription?._id || null,
          planCode: order.planCode,
          originalAmount: order.originalAmount ?? null,
          discountAmount: order.discountAmount || 0,
          finalAmount: order.amount,
          redeemedAt: order.paidAt || new Date(),
        },
      },
      { ...sessOpt, upsert: true }
    );
  },

  // -------------------------------------------------------------------------
  // Admin
  // -------------------------------------------------------------------------

  parseCouponInput(input, { existing = null, planCodes = [] } = {}) {
    const body = input && typeof input === 'object' ? input : {};
    const out = {};
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    const fail = (message) => { throw new AppError(message, BAD); };
    const optionalNumber = (key, label, { integer = false, min = 0 } = {}) => {
      if (!has(key)) return;
      const raw = body[key];
      if (raw === null || raw === '' || raw === undefined) { out[key] = null; return; }
      const num = Number(raw);
      if (!Number.isFinite(num) || num < min || (integer && !Number.isInteger(num))) {
        fail(`${label} must be ${integer ? 'a whole number' : 'a number'} of at least ${min}.`);
      }
      out[key] = integer ? num : roundMoney(num);
    };
    const optionalDate = (key, label) => {
      if (!has(key)) return;
      const raw = body[key];
      if (raw === null || raw === '' || raw === undefined) { out[key] = null; return; }
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) fail(`${label} is not a valid date.`);
      out[key] = date;
    };

    if (!existing) {
      const code = normalizeCouponCode(body.code);
      if (!CODE_PATTERN.test(code)) {
        fail('Coupon code must be 3–30 characters: letters, numbers, hyphen or underscore.');
      }
      out.code = code;
    } else if (has('code') && normalizeCouponCode(body.code) !== existing.code) {
      fail('A coupon code cannot be changed after it is created.');
    }

    if (has('description')) {
      if (body.description !== null && typeof body.description !== 'string') fail('Description must be text.');
      const text = (body.description || '').trim();
      if (text.length > 200) fail('Description can be at most 200 characters.');
      out.description = text;
    }
    if (has('discountType') || !existing) {
      if (!['PERCENTAGE', 'FLAT'].includes(body.discountType)) fail('Discount type must be percentage or fixed amount.');
      out.discountType = body.discountType;
    }
    if (has('discountValue') || !existing) {
      const value = Number(body.discountValue);
      if (!Number.isFinite(value) || value <= 0) fail('Discount value must be greater than 0.');
      out.discountValue = roundMoney(value);
    }
    optionalNumber('maxDiscountAmount', 'Maximum discount', { min: 1 });
    optionalNumber('minAmount', 'Minimum subscription amount', { min: 0 });
    optionalNumber('maxUses', 'Total usage limit', { integer: true, min: 1 });
    optionalNumber('perUserLimit', 'Per-customer limit', { integer: true, min: 1 });
    optionalDate('startsAt', 'Start date');
    optionalDate('validUntil', 'Expiry date');

    if (has('applicablePlanCodes')) {
      const list = body.applicablePlanCodes;
      if (list !== null && !Array.isArray(list)) fail('Plans must be a list of plan codes.');
      const codes = [...new Set((list || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean))];
      const unknown = codes.filter((c) => !planCodes.includes(c));
      if (unknown.length) fail(`Unknown plan code: ${unknown.join(', ')}.`);
      out.applicablePlanCodes = codes;
    }
    if (has('isActive')) {
      if (typeof body.isActive !== 'boolean') fail('Active must be true or false.');
      out.isActive = body.isActive;
    }

    const merged = { ...(existing || {}), ...out };
    if (merged.discountType === 'PERCENTAGE' && merged.discountValue > 100) {
      fail('A percentage discount cannot be more than 100%.');
    }
    if (merged.discountType === 'FLAT' && merged.maxDiscountAmount !== null && merged.maxDiscountAmount !== undefined) {
      if (has('maxDiscountAmount') && out.maxDiscountAmount !== null) {
        fail('Maximum discount applies only to percentage coupons.');
      }
      out.maxDiscountAmount = null;
    }
    if (merged.startsAt && merged.validUntil && new Date(merged.validUntil) <= new Date(merged.startsAt)) {
      fail('Expiry date must be after the start date.');
    }
    if (existing && merged.maxUses !== null && merged.maxUses !== undefined && merged.maxUses < (existing.usedCount || 0)) {
      fail(`Total usage limit cannot be below the ${existing.usedCount} uses already made.`);
    }
    return out;
  },

  buildListFilter({ search, status, type } = {}, now = new Date()) {
    const filter = {};
    const regex = createSafeSearchRegex(search, 'i', 60, 'Search');
    if (regex) filter.$or = [{ code: regex }, { description: regex }];
    if (type) {
      if (!['PERCENTAGE', 'FLAT'].includes(type)) throw new AppError('Unknown discount type filter.', BAD);
      filter.discountType = type;
    }
    const and = [];
    switch (status || '') {
      case '':
      case 'all':
        break;
      case 'active':
        filter.isActive = true;
        and.push(
          { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
          { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] },
          { $or: [{ maxUses: null }, { $expr: { $lt: ['$usedCount', '$maxUses'] } }] }
        );
        break;
      case 'inactive':
        filter.isActive = false;
        break;
      case 'expired':
        filter.validUntil = { $lt: now };
        break;
      case 'scheduled':
        filter.isActive = true;
        filter.startsAt = { $gt: now };
        break;
      case 'exhausted':
        and.push({ maxUses: { $ne: null } }, { $expr: { $gte: ['$usedCount', '$maxUses'] } });
        break;
      default:
        throw new AppError('Unknown status filter.', BAD);
    }
    if (and.length) filter.$and = and;
    return filter;
  },

  serialize(coupon, now = new Date()) {
    const c = coupon.toObject ? coupon.toObject() : coupon;
    return {
      _id: c._id,
      code: c.code,
      description: c.description || '',
      discountType: c.discountType,
      discountValue: c.discountValue,
      maxDiscountAmount: c.maxDiscountAmount ?? null,
      minAmount: c.minAmount ?? null,
      startsAt: c.startsAt || null,
      validUntil: c.validUntil || null,
      maxUses: c.maxUses ?? null,
      perUserLimit: c.perUserLimit ?? null,
      applicablePlanCodes: c.applicablePlanCodes || [],
      usedCount: c.usedCount || 0,
      isActive: c.isActive !== false,
      state: couponState(c, now),
      createdBy: c.createdBy?.adminName ? { adminName: c.createdBy.adminName } : null,
      updatedBy: c.updatedBy?.adminName ? { adminName: c.updatedBy.adminName } : null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  },

  /** Fields a shop may see about a coupon it applied */
  publicView(coupon) {
    return {
      code: coupon.code,
      description: coupon.description || '',
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      maxDiscountAmount: coupon.maxDiscountAmount ?? null,
      validUntil: coupon.validUntil || null,
    };
  },

  async knownPlanCodes() {
    const settings = await getOrCreateSubscriptionSettings();
    return (settings.durations || []).map((d) => String(d.code).toUpperCase());
  },

  async createCoupon(input, adminUser, req = null) {
    const data = this.parseCouponInput(input, { planCodes: await this.knownPlanCodes() });
    if (await Coupon.exists({ code: data.code })) {
      throw new AppError('A coupon with this code already exists.', HTTP_STATUS.CONFLICT);
    }
    const by = { adminId: adminUser?._id || null, adminName: adminUser?.ownerName || 'Admin' };
    let coupon;
    try {
      coupon = await Coupon.create({ ...data, isActive: data.isActive !== false, usedCount: 0, createdBy: by, updatedBy: by });
    } catch (err) {
      if (err?.code === 11000) throw new AppError('A coupon with this code already exists.', HTTP_STATUS.CONFLICT);
      throw err;
    }
    const view = this.serialize(coupon);
    await logAdminAuditAction({
      adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
      action: 'COUPON_CREATED', targetType: 'COUPON', targetId: coupon._id, targetName: coupon.code,
      details: `Created coupon ${coupon.code}.`, newValue: view, req,
    });
    return view;
  },

  async updateCoupon(couponId, input, adminUser, req = null) {
    if (!mongoose.isValidObjectId(couponId)) throw new AppError('Coupon not found.', HTTP_STATUS.NOT_FOUND);
    const existing = await Coupon.findById(couponId).lean();
    if (!existing) throw new AppError('Coupon not found.', HTTP_STATUS.NOT_FOUND);
    const data = this.parseCouponInput(input, { existing, planCodes: await this.knownPlanCodes() });
    const updated = await Coupon.findOneAndUpdate(
      { _id: existing._id },
      { $set: { ...data, updatedBy: { adminId: adminUser?._id || null, adminName: adminUser?.ownerName || 'Admin' } } },
      { returnDocument: 'after', runValidators: true }
    ).lean();
    const oldView = this.serialize(existing);
    const newView = this.serialize(updated);
    await logAdminAuditAction({
      adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
      action: 'COUPON_UPDATED', targetType: 'COUPON', targetId: existing._id, targetName: existing.code,
      details: `Updated coupon ${existing.code}.`, oldValue: oldView, newValue: newView, req,
    });
    return newView;
  },

  async setCouponActive(couponId, isActive, adminUser, req = null) {
    if (typeof isActive !== 'boolean') throw new AppError('Active must be true or false.', BAD);
    if (!mongoose.isValidObjectId(couponId)) throw new AppError('Coupon not found.', HTTP_STATUS.NOT_FOUND);
    const before = await Coupon.findOneAndUpdate(
      { _id: couponId },
      { $set: { isActive, updatedBy: { adminId: adminUser?._id || null, adminName: adminUser?.ownerName || 'Admin' } } },
      { returnDocument: 'before' }
    ).lean();
    if (!before) throw new AppError('Coupon not found.', HTTP_STATUS.NOT_FOUND);
    await logAdminAuditAction({
      adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
      action: isActive ? 'COUPON_ACTIVATED' : 'COUPON_DEACTIVATED', targetType: 'COUPON',
      targetId: before._id, targetName: before.code,
      details: `${isActive ? 'Activated' : 'Deactivated'} coupon ${before.code}.`,
      oldValue: { isActive: before.isActive }, newValue: { isActive }, req,
    });
    return this.serialize({ ...before, isActive });
  },

  async listCoupons(query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
    const filter = this.buildListFilter(query);
    const sortFields = { createdAt: 'createdAt', code: 'code', usedCount: 'usedCount', validUntil: 'validUntil' };
    const sortKey = sortFields[query.sort] || 'createdAt';
    const sortDir = query.order === 'asc' ? 1 : -1;

    const [items, total] = await Promise.all([
      Coupon.find(filter).sort({ [sortKey]: sortDir, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Coupon.countDocuments(filter),
    ]);
    const now = new Date();
    return {
      coupons: items.map((c) => this.serialize(c, now)),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    };
  },

  async getCoupon(couponId) {
    if (!mongoose.isValidObjectId(couponId)) throw new AppError('Coupon not found.', HTTP_STATUS.NOT_FOUND);
    const coupon = await Coupon.findById(couponId).lean();
    if (!coupon) throw new AppError('Coupon not found.', HTTP_STATUS.NOT_FOUND);

    const [totals] = await CouponRedemption.aggregate([
      { $match: { $or: [{ couponId: coupon._id }, { couponId: null, code: coupon.code }] } },
      { $group: { _id: null, redemptions: { $sum: 1 }, discountGiven: { $sum: '$discountAmount' }, revenue: { $sum: '$finalAmount' }, shops: { $addToSet: '$userId' } } },
    ]);
    const pendingCheckouts = await PaymentOrder.countDocuments({
      status: 'CREATED',
      couponReserved: true,
      $or: [{ couponId: coupon._id }, { couponCode: coupon.code }],
    });
    return {
      coupon: this.serialize(coupon),
      stats: {
        redemptions: totals?.redemptions || 0,
        discountGiven: roundMoney(totals?.discountGiven || 0),
        revenue: roundMoney(totals?.revenue || 0),
        shops: totals?.shops?.length || 0,
        pendingCheckouts,
      },
    };
  },

  async getCouponUsage(couponId, query = {}) {
    const { coupon } = await this.getCoupon(couponId);
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
    const filter = { couponCode: coupon.code };
    if (query.status) {
      if (!['CREATED', 'PAID', 'FAILED', 'CANCELLED'].includes(query.status)) {
        throw new AppError('Unknown order status filter.', BAD);
      }
      filter.status = query.status;
    }
    const [orders, total] = await Promise.all([
      PaymentOrder.find(
        filter,
        'userId planCode planName amount originalAmount discountAmount status couponReserved razorpayOrderId createdAt paidAt'
      ).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PaymentOrder.countDocuments(filter),
    ]);

    const userIds = [...new Set(orders.map((o) => String(o.userId)))];
    const [users, shops, redemptions] = await Promise.all([
      User.find({ _id: { $in: userIds } }, 'ownerName mobile').lean(),
      ShopSettings.find({ userId: { $in: userIds } }, 'userId shopName').lean(),
      CouponRedemption.find({ paymentOrderId: { $in: orders.map((o) => o._id) } }, 'paymentOrderId subscriptionId redeemedAt').lean(),
    ]);
    const userMap = new Map(users.map((u) => [String(u._id), u]));
    const shopMap = new Map(shops.map((s) => [String(s.userId), s.shopName]));
    const redemptionMap = new Map(redemptions.map((r) => [String(r.paymentOrderId), r]));

    return {
      coupon,
      usage: orders.map((o) => {
        const u = userMap.get(String(o.userId));
        const r = redemptionMap.get(String(o._id));
        return {
          _id: o._id,
          userId: o.userId,
          shopName: shopMap.get(String(o.userId)) || '',
          ownerName: u?.ownerName || '',
          mobile: u?.mobile || '',
          planCode: o.planCode,
          planName: o.planName,
          originalAmount: o.originalAmount ?? null,
          discountAmount: o.discountAmount ?? null,
          finalAmount: o.amount,
          status: o.status,
          holdsReservation: Boolean(o.couponReserved),
          redeemed: Boolean(r),
          subscriptionId: r?.subscriptionId || null,
          razorpayOrderId: o.razorpayOrderId,
          createdAt: o.createdAt,
          paidAt: o.paidAt || null,
        };
      }),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    };
  },
};

import mongoose from 'mongoose';
import { SubscriptionPlan } from './subscriptionPlan.model.js';
import { UserSubscription } from './userSubscription.model.js';
import { PaymentOrder } from './paymentOrder.model.js';
import { couponService } from './coupon.service.js';
import { User } from '../auth/user.model.js';
import { AppError } from '../../utils/appError.js';
import { HTTP_STATUS } from '../../common/httpStatuses.js';
import { razorpayService } from './razorpay.service.js';
import { SystemSetting } from '../admin/models/systemSetting.model.js';
import { getOrCreateSubscriptionSettings } from '../admin/services/admin.service.js';
import { SubscriptionHistory } from '../admin/models/subscriptionHistory.model.js';
import { redisService } from '../../services/redis.service.js';
import { envConfig } from '../../config/env.config.js';
import { logger } from '../../config/logger.config.js';
import { isTransactionUnsupportedError } from '../../utils/transaction.utils.js';

export const subscriptionService = {
  async seedInitialPlans() {
    const subSettings = await getOrCreateSubscriptionSettings();
    return subSettings;
  },

  async getSubscriptionConfig() {
    const subSettings = await getOrCreateSubscriptionSettings();
    const systemSettings = await SystemSetting.find().lean();
    
    let isSubscriptionSystemActive = true;
    const sysSetting = systemSettings.find((s) => s.key === 'subscriptionSystemEnabled');
    if (sysSetting && typeof sysSetting.value === 'boolean') {
      isSubscriptionSystemActive = sysSetting.value;
    }
    if (typeof subSettings.isSubscriptionSystemActive === 'boolean') {
      isSubscriptionSystemActive = isSubscriptionSystemActive && subSettings.isSubscriptionSystemActive;
    }

    const defaultFeatures = [
      'Complete VEDIXA Fertilizer ERP',
      'FIFO & Batch-wise Inventory Tracking',
      'Barcode Scanning & Custom Thermal/A4 Printing',
      'GST Billing & Tax Calculation',
      'WhatsApp Invoice Sharing',
      'Customer & Supplier Financial Ledgers',
      'Real-Time Dashboard Analytics',
      'Priority Customer Support',
    ];

    const activePlans = (subSettings.durations || [])
      .filter((d) => d.isEnabled !== false)
      .map((d) => {
        const hasOffer = d.offerPrice && Number(d.offerPrice) > 0 && Number(d.offerPrice) < Number(d.amount);
        const effectivePrice = hasOffer ? Number(d.offerPrice) : Number(d.amount);
        const originalPrice = hasOffer ? Number(d.amount) : null;

        return {
          code: d.code,
          name: d.label,
          billingPeriod: `${d.months} Month${d.months > 1 ? 's' : ''}`,
          months: d.months,
          amount: Number(d.amount),
          offerPrice: d.offerPrice ? Number(d.offerPrice) : null,
          price: effectivePrice,
          originalPrice: originalPrice,
          isPopular: d.months === 3 || d.code === '3_MONTHS',
          discountTokens: d.months * 5,
          isActive: true,
          features: defaultFeatures,
        };
      });

    return {
      isSubscriptionSystemActive,
      plans: activePlans,
      rawSettings: subSettings,
    };
  },

  async getAllPlans() {
    const config = await this.getSubscriptionConfig();
    return config.plans;
  },

  evaluateSubscription(sub, user = null, now = new Date()) {
    if (!sub) {
      if (user && (user.role === 'admin' || user.role === 'superadmin' || user.role === 'SUPER_ADMIN' || user.role === 'ADMIN')) {
        return {
          hasActiveSubscription: true,
          subscriptionStatus: 'SUBSCRIPTION_ACTIVE',
          subscriptionType: 'ADMIN_GRANTED',
          status: 'ACTIVE',
          isTrial: false,
          isExpired: false,
          remainingDays: 9999,
          remainingHours: 9999 * 24,
          remainingMinutes: 9999 * 24 * 60,
          trialStartedAt: null,
          trialExpiresAt: null,
          expiryDate: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
          subscription: null,
          serverTime: now,
        };
      }

      return {
        hasActiveSubscription: false,
        subscriptionStatus: 'TRIAL_EXPIRED',
        subscriptionType: null,
        status: 'EXPIRED',
        isTrial: true,
        isExpired: true,
        remainingDays: 0,
        remainingHours: 0,
        remainingMinutes: 0,
        trialStartedAt: null,
        trialExpiresAt: null,
        expiryDate: null,
        subscription: null,
        serverTime: now,
      };
    }

    // 1. Determine explicit or resolved subscriptionType
    let subscriptionType = sub.subscriptionType || null;
    let isTrial = false;

    if (subscriptionType) {
      // Explicit subscriptionType is the source of truth
      isTrial = subscriptionType === 'SYSTEM_TRIAL';
    } else {
      // 2. Safe deterministic fallback for legacy documents without subscriptionType
      if (sub.paymentStatus === 'SUCCESS' || Number(sub.amountPaid || 0) > 0 || sub.razorpayPaymentId) {
        subscriptionType = 'PAID';
        isTrial = false;
      } else if (sub.paymentStatus === 'ADMIN_GRANTED' || (sub.activatedByAdmin === true && sub.paymentStatus !== 'DEMO')) {
        subscriptionType = 'ADMIN_GRANTED';
        isTrial = false;
      } else if (sub.paymentStatus === 'DEMO' && sub.activatedByAdmin === true) {
        subscriptionType = 'DEMO';
        isTrial = false;
      } else if (sub.paymentStatus === 'DEMO' && !sub.activatedByAdmin) {
        subscriptionType = 'SYSTEM_TRIAL';
        isTrial = true;
      } else {
        // Unknown / ambiguous legacy records default to isTrial = false
        subscriptionType = null;
        isTrial = false;
      }
    }

    // Trial timestamps (Dynamic from stored subscription document)
    let trialStartedAt = sub.trialStartedAt || sub.startDate || sub.createdAt || now;
    let trialExpiresAt = sub.trialExpiresAt || sub.expiryDate;

    if (isTrial && !trialExpiresAt) {
      trialExpiresAt = sub.expiryDate || trialStartedAt;
    }

    const effectiveExpiry = isTrial && trialExpiresAt
      ? new Date(trialExpiresAt)
      : (sub.expiryDate ? new Date(sub.expiryDate) : new Date(now));
    const isExpired = now.getTime() >= effectiveExpiry.getTime();

    let subscriptionStatus = 'TRIAL_ACTIVE';
    let status = sub.status || 'ACTIVE';

    if (sub.status === 'CANCELLED') {
      subscriptionStatus = 'CANCELLED';
      status = 'CANCELLED';
    } else if (sub.status === 'INACTIVE') {
      subscriptionStatus = 'INACTIVE';
      status = 'INACTIVE';
    } else if (isTrial) {
      subscriptionStatus = isExpired ? 'TRIAL_EXPIRED' : 'TRIAL_ACTIVE';
      status = isExpired ? 'EXPIRED' : 'ACTIVE';
    } else {
      subscriptionStatus = isExpired ? 'SUBSCRIPTION_EXPIRED' : 'SUBSCRIPTION_ACTIVE';
      status = isExpired ? 'EXPIRED' : 'ACTIVE';
    }

    const hasActiveSubscription = !isExpired && status === 'ACTIVE';

    const remainingMs = Math.max(0, effectiveExpiry.getTime() - now.getTime());
    const remainingHours = Math.floor(remainingMs / (1000 * 60 * 60));
    const remainingDays = Math.ceil(remainingMs / (1000 * 60 * 60 * 24));
    const remainingMinutes = Math.floor(remainingMs / (1000 * 60));

    return {
      hasActiveSubscription,
      subscriptionStatus,
      subscriptionType,
      status,
      isTrial,
      isExpired,
      trialStartedAt: isTrial ? trialStartedAt : sub.trialStartedAt,
      trialExpiresAt: isTrial ? trialExpiresAt : sub.trialExpiresAt,
      expiryDate: effectiveExpiry,
      remainingDays,
      remainingHours,
      remainingMinutes,
      remainingMs,
      subscription: sub,
      serverTime: now,
    };
  },

  async invalidateSubscriptionCache(userId) {
    if (!userId) return;
    try {
      await redisService.del(`cache:sub:${userId.toString()}`);
    } catch (err) {
      logger.debug(`[Subscription Cache] Invalidation error for user ${userId}: ${err?.message}`);
    }
  },

  async getUserSubscription(userId, existingUser = null) {
    if (!userId) {
      return {
        hasActiveSubscription: false,
        subscriptionStatus: 'TRIAL_EXPIRED',
        subscription: null,
      };
    }

    const userIdStr = userId.toString();
    const cacheKey = `cache:sub:${userIdStr}`;
    const now = new Date();

    // 1. Try Redis short-lived cache
    try {
      const cached = await redisService.get(cacheKey);
      if (cached && typeof cached === 'object') {
        const userRole = existingUser?.role || cached.userRole;
        const userObj = existingUser || (userRole ? { role: userRole } : null);
        const evaluated = this.evaluateSubscription(cached.sub, userObj, now);

        // Stale Cache Defense: If cached subscription is now expired or not active,
        // invalidate the cache immediately so it never grants unauthorized access
        if (!evaluated.hasActiveSubscription) {
          await redisService.del(cacheKey);
        }
        return evaluated;
      }
    } catch (cacheErr) {
      logger.debug(`[Subscription Cache] Cache read error for ${userIdStr}: ${cacheErr?.message}`);
    }

    // 2. Cache Miss or Fallback - query DB with .lean() and minimal fields
    let user = existingUser;
    if (!user) {
      let userQuery = User.findById(userId);
      if (userQuery && typeof userQuery.select === 'function') {
        userQuery = userQuery.select('_id role ownerName email mobile');
      }
      if (userQuery && typeof userQuery.lean === 'function') {
        userQuery = userQuery.lean();
      }
      user = await userQuery;
    }

    let subQuery = UserSubscription.findOne({ userId });
    if (subQuery && typeof subQuery.select === 'function') {
      subQuery = subQuery.select('-__v');
    }
    if (subQuery && typeof subQuery.lean === 'function') {
      subQuery = subQuery.lean();
    }
    const sub = await subQuery;

    const evaluated = this.evaluateSubscription(sub, user, now);

    // GET Request Safety: No database writes (sub.save) during read-only evaluations.
    // Evaluated object dynamically calculates accurate status without mutating database on read.

    // 3. Cache in Redis with short TTL (60s for active, 30s for expired/not found)
    try {
      const ttl = evaluated.hasActiveSubscription ? 60 : 30;
      await redisService.set(cacheKey, { sub, userRole: user?.role }, ttl);
    } catch (cacheSetErr) {
      logger.debug(`[Subscription Cache] Cache write error for ${userIdStr}: ${cacheSetErr?.message}`);
    }

    return evaluated;
  },

  /**
   * Price a plan with a coupon for the signed-in shop. The plan price always comes from
   * the server's plan list; the browser only names the plan. Reserves nothing.
   * Older callers that send only a price get the enabled plan with that exact price.
   */
  async validateCoupon(userId, { code, planCode, price } = {}) {
    const config = await this.getSubscriptionConfig();
    let plan = null;
    if (typeof planCode === 'string' && planCode.trim()) {
      plan = config.plans.find((p) => p.code.toUpperCase() === planCode.trim().toUpperCase());
      if (!plan) throw new AppError('Select a valid subscription plan.', HTTP_STATUS.BAD_REQUEST);
    } else if (price !== undefined && price !== null && price !== '') {
      plan = config.plans.find((p) => Number(p.price) === Number(price));
    }
    if (!plan) throw new AppError('Select a subscription plan first.', HTTP_STATUS.BAD_REQUEST);

    const quoted = await couponService.quote({ userId, code, plan });
    return {
      valid: true,
      planCode: plan.code,
      planName: plan.name,
      originalAmount: quoted.originalAmount,
      discountAmount: quoted.discountAmount,
      finalAmount: quoted.finalAmount,
      coupon: couponService.publicView(quoted.coupon),
    };
  },

  /**
   * Create Razorpay Order & Save PaymentOrder in Database (Server Source of Truth)
   */
  async createRazorpayOrder(userId, { planCode, couponCode }) {
    if (!userId) {
      throw new AppError('Authentication required.', HTTP_STATUS.UNAUTHORIZED);
    }
    const config = await this.getSubscriptionConfig();
    if (!config.isSubscriptionSystemActive) {
      throw new AppError('Subscriptions are temporarily unavailable.', HTTP_STATUS.BAD_REQUEST);
    }

    if (!planCode || typeof planCode !== 'string' || !planCode.trim()) {
      throw new AppError('Subscription plan code is required.', HTTP_STATUS.BAD_REQUEST);
    }

    const cleanPlanCode = planCode.trim().toUpperCase();
    const plan = config.plans.find((p) => p.code.toUpperCase() === cleanPlanCode);

    if (!plan) {
      throw new AppError(`Invalid subscription plan code: '${planCode}'. Please select a valid plan.`, HTTP_STATUS.BAD_REQUEST);
    }

    const basePrice = Number(plan.price);
    const hasCoupon = typeof couponCode === 'string' && couponCode.trim() !== '';
    if (couponCode !== undefined && couponCode !== null && typeof couponCode !== 'string') {
      throw new AppError('Coupon code must be text.', HTTP_STATUS.BAD_REQUEST);
    }

    // The amount is calculated here from the plan and the coupon rules; nothing the browser
    // sends about prices or discounts is used. Coupon uses are reserved atomically.
    let reservation = null;
    if (hasCoupon) {
      reservation = await couponService.reserveForCheckout({ userId, code: couponCode, plan });
    }
    const coupon = reservation?.coupon || null;
    const finalAmount = reservation ? reservation.finalAmount : basePrice;
    const discountAmount = reservation ? reservation.discountAmount : 0;
    const couponReserved = Boolean(reservation?.couponReserved);
    const couponUserReserved = Boolean(reservation?.couponUserReserved);
    let orderData;
    let paymentOrder;
    try {
      orderData = await razorpayService.createOrder({
        amountInRupees: finalAmount,
        receipt: `sub_${userId.toString().slice(-6)}_${Date.now()}`,
        notes: {
          userId: userId.toString(),
          planCode: plan.code,
          couponCode: coupon ? coupon.code : '',
        },
      });

      // The signature later proves which order was paid, so the order itself must carry our amount
      if (Number(orderData.amount) !== Math.round(finalAmount * 100) || (orderData.currency || 'INR') !== 'INR') {
        throw new AppError('Payment gateway returned an unexpected order amount. Please try again.', HTTP_STATUS.SERVICE_UNAVAILABLE);
      }

      // Persist PaymentOrder in Database as Server Source of Truth
      paymentOrder = await PaymentOrder.create({
        userId,
        razorpayOrderId: orderData.orderId,
        planCode: plan.code,
        planName: plan.name,
        months: plan.months || 1,
        amount: finalAmount,
        currency: orderData.currency || 'INR',
        couponCode: coupon ? coupon.code : null,
        couponId: coupon ? coupon._id : null,
        couponReserved,
        couponUserReserved,
        originalAmount: basePrice,
        discountAmount,
        status: 'CREATED',
      });
    } catch (orderErr) {
      if (paymentOrder && paymentOrder._id) {
        await this.releaseOrderCouponReservation({ _id: paymentOrder._id });
      } else if (reservation) {
        await couponService.undoCheckoutReservation({ coupon, userId, couponReserved, couponUserReserved });
      }
      throw orderErr;
    }

    return {
      orderId: orderData.orderId,
      amount: orderData.amount,
      currency: orderData.currency,
      keyId: orderData.keyId,
      planCode: plan.code,
      planName: plan.name,
      originalPrice: plan.originalPrice || plan.amount,
      offerPrice: plan.offerPrice,
      price: plan.price,
      originalAmount: basePrice,
      discountAmount,
      finalAmount,
      couponCode: coupon ? coupon.code : null,
    };
  },

  /**
   * Atomically release coupon reservation for a PaymentOrder.
   * Guarantees at-most-once release:
   * 1. Atomically transitions couponReserved: true -> false
   * 2. Strictly enforces order status is NOT 'PAID' or 'SUCCESS' (protects paid orders)
   * 3. Decrements Coupon.usedCount only if the atomic transition succeeded.
   */
  async releaseOrderCouponReservation(orderQuery) {
    return couponService.releaseOrder(orderQuery);
  },

  /**
   * Compare a payment reported by Razorpay with the order this server created.
   * Throws unless the status, currency and amount all match.
   */
  assertPaymentMatchesOrder(order, payment, allowedStatuses = ['captured']) {
    const expectedPaise = Math.round(Number(order.amount) * 100);
    const amount = Number(payment?.amount);
    const fee = Number(payment?.fee) || 0;
    // When the customer bears the gateway fee, Razorpay reports order amount + fee.
    const amountMatches = amount === expectedPaise || (fee > 0 && amount - fee === expectedPaise);
    const currencyMatches = String(payment?.currency || '').toUpperCase() === String(order.currency || 'INR').toUpperCase();

    if (!allowedStatuses.includes(payment?.status) || !currencyMatches || !amountMatches) {
      logger.error(
        `❌ Security Violation: Razorpay payment ${payment?.id} does not match order ${order.razorpayOrderId} ` +
        `(status: ${payment?.status}, currency: ${payment?.currency}, amount: ${payment?.amount}, expected: ${expectedPaise})`
      );
      throw new AppError('Payment details do not match the subscription order.', HTTP_STATUS.BAD_REQUEST);
    }
  },

  /**
   * Internal Core Idempotent Payment Fulfillment Helper
   *
   * One paid order extends the subscription exactly once. The order ID is added to
   * UserSubscription.appliedOrderIds in the same atomic write that moves the expiry date,
   * so repeated, concurrent and interrupted calls can never extend it a second time.
   * Callers must already have verified the payment with Razorpay.
   */
  async fulfillSubscriptionPayment({
    razorpayOrderId,
    razorpayPaymentId = null,
    razorpaySignature = null,
    expectedUserId = null,
  }) {
    if (!razorpayOrderId) {
      throw new AppError('Razorpay order ID is required for payment fulfillment.', HTTP_STATUS.BAD_REQUEST);
    }

    const order = await PaymentOrder.findOne({ razorpayOrderId });
    if (!order) {
      logger.error(`❌ Payment Fulfillment Error: No PaymentOrder found for Order ID: ${razorpayOrderId}`);
      throw new AppError('Payment order record not found.', HTTP_STATUS.NOT_FOUND);
    }

    // Risk 1: Payment ownership verification
    if (expectedUserId && order.userId.toString() !== expectedUserId.toString()) {
      logger.error(`❌ Security Violation: User ${expectedUserId} attempted to fulfill order ${razorpayOrderId} belonging to user ${order.userId}`);
      throw new AppError('Unauthorized: Payment order does not belong to the authenticated user.', HTTP_STATUS.FORBIDDEN);
    }

    const alreadyUsedError = () =>
      new AppError('This payment has already been used for another order.', HTTP_STATUS.CONFLICT);

    // Core execution unit supporting both MongoDB Sessions/Transactions and Fallback
    const executeFulfillmentWrites = async (session = null) => {
      const sessOpt = session ? { session } : {};
      const findSubscription = () => UserSubscription.findOne({ userId: order.userId }, null, sessOpt);

      // 1. Claim the order, or find out what already happened to it
      let currentOrder = await PaymentOrder.findOne({ _id: order._id }, null, sessOpt);

      if (currentOrder.status === 'PAID' && currentOrder.fulfillmentState !== 'PENDING') {
        const existingSub = await findSubscription();
        // Orders paid before fulfillmentState existed count as used. The only safe recovery
        // for them is an account that never received any subscription record.
        if (existingSub || currentOrder.fulfillmentState === 'DONE') {
          return existingSub;
        }
      }

      const paymentId = currentOrder.status === 'PAID'
        ? currentOrder.razorpayPaymentId || razorpayPaymentId
        : razorpayPaymentId;
      if (!paymentId) {
        throw new AppError('Razorpay payment ID is required for payment fulfillment.', HTTP_STATUS.BAD_REQUEST);
      }

      // A Razorpay payment can pay for one order only
      const [otherOrder, otherSub] = [
        await PaymentOrder.findOne({ razorpayPaymentId: paymentId, _id: { $ne: order._id } }, '_id', sessOpt).lean(),
        await UserSubscription.findOne(
          { razorpayPaymentId: paymentId, razorpayOrderId: { $ne: razorpayOrderId } },
          '_id',
          sessOpt
        ).lean(),
      ];
      if (otherOrder || otherSub) {
        logger.error(`❌ Security Violation: Razorpay Payment ID ${paymentId} is already used by another order (attempted on ${razorpayOrderId})`);
        throw alreadyUsedError();
      }

      currentOrder = await PaymentOrder.findOneAndUpdate(
        { _id: order._id, fulfillmentState: { $ne: 'DONE' } },
        {
          $set: {
            status: 'PAID',
            fulfillmentState: 'PENDING',
            razorpayPaymentId: paymentId,
            razorpaySignature: razorpaySignature || currentOrder.razorpaySignature,
            paidAt: currentOrder.paidAt || new Date(),
          },
        },
        { ...sessOpt, returnDocument: 'after' }
      );
      if (!currentOrder) {
        return await findSubscription();
      }

      // 2. Apply the order to the subscription exactly once
      const monthsToAdd = currentOrder.months || 1;
      let sub = null;
      for (let attempt = 0; attempt < 10 && !sub; attempt += 1) {
        const current = await findSubscription();
        if (current?.appliedOrderIds?.includes(razorpayOrderId)) {
          sub = current;
          break;
        }

        const now = new Date();
        const isCurrentActive = current && current.status === 'ACTIVE' && current.expiryDate && new Date(current.expiryDate) > now;
        const baseDate = isCurrentActive ? new Date(current.expiryDate) : currentOrder.paidAt;

        // Safe Month Addition (Handles Jan 31 + 1 month -> Feb 28/29)
        const expectedMonth = (baseDate.getMonth() + monthsToAdd) % 12;
        const targetExpiryDate = new Date(baseDate.getTime());
        targetExpiryDate.setMonth(targetExpiryDate.getMonth() + monthsToAdd);
        if (targetExpiryDate.getMonth() !== expectedMonth) {
          targetExpiryDate.setDate(0); // Adjust for month overflow
        }

        const fields = {
          subscriptionType: 'PAID',
          planCode: currentOrder.planCode,
          planName: currentOrder.planName,
          status: 'ACTIVE',
          subscriptionStatus: 'SUBSCRIPTION_ACTIVE',
          startDate: isCurrentActive ? current.startDate : currentOrder.paidAt,
          expiryDate: targetExpiryDate,
          discountTokensTotal: monthsToAdd * 5,
          discountTokensRemaining: monthsToAdd * 5,
          couponCode: currentOrder.couponCode,
          amountPaid: currentOrder.amount,
          paymentStatus: 'SUCCESS',
          razorpayOrderId,
          razorpayPaymentId: paymentId,
          razorpaySignature: currentOrder.razorpaySignature,
          activatedByAdmin: false,
          activationType: 'ONLINE_PAYMENT',
        };

        if (current) {
          // Matches only if nobody changed the subscription since it was read; otherwise re-read
          sub = await UserSubscription.findOneAndUpdate(
            {
              _id: current._id,
              appliedOrderIds: { $ne: razorpayOrderId },
              expiryDate: current.expiryDate,
              status: current.status,
            },
            { $set: fields, $push: { appliedOrderIds: razorpayOrderId } },
            { ...sessOpt, returnDocument: 'after', runValidators: true }
          );
        } else {
          [sub] = await UserSubscription.create(
            [{ userId: currentOrder.userId, ...fields, appliedOrderIds: [razorpayOrderId] }],
            sessOpt
          );
        }
      }
      if (!sub) {
        throw new AppError('Subscription is being updated. Please try again.', HTTP_STATUS.CONFLICT);
      }

      // 3. Record Online SubscriptionHistory Record (Deduplicated)
      const existingHistory = await SubscriptionHistory.findOne({ razorpayOrderId }, '_id', sessOpt).lean();
      if (!existingHistory) {
        const user = await User.findById(currentOrder.userId, 'ownerName mobile', sessOpt).lean();
        await SubscriptionHistory.create(
          [{
            userId: currentOrder.userId,
            userName: user?.ownerName || 'User',
            userMobile: user?.mobile || '',
            planCode: currentOrder.planCode,
            planName: currentOrder.planName,
            durationLabel: `${monthsToAdd} Month${monthsToAdd > 1 ? 's' : ''}`,
            durationMonths: monthsToAdd,
            durationDays: monthsToAdd * 30,
            startDate: sub.startDate,
            expiryDate: sub.expiryDate,
            amountPaid: currentOrder.amount,
            source: 'ONLINE_PAYMENT',
            paymentStatus: 'SUCCESS',
            reason: `Online Subscription Purchase (${currentOrder.planCode})`,
            razorpayOrderId,
            razorpayPaymentId: paymentId,
          }],
          sessOpt
        );
      }

      // 4. Close the order. Only the call that closes it counts the coupon.
      const closedOrder = await PaymentOrder.findOneAndUpdate(
        { _id: order._id, fulfillmentState: 'PENDING' },
        { $set: { fulfillmentState: 'DONE', fulfilledAt: new Date() } },
        { ...sessOpt, returnDocument: 'after' }
      );

      // 5. Record the coupon redemption, and count uses that were released before payment
      if (closedOrder?.couponCode) {
        await couponService.recordPaidOrder(closedOrder, sub, sessOpt);
      }

      return sub;
    };

    const runFulfillment = async () => {
      const session = await mongoose.startSession();
      try {
        // withTransaction retries the write conflicts caused by webhook and browser arriving together
        return await session.withTransaction(() => executeFulfillmentWrites(session));
      } catch (txnErr) {
        if (!isTransactionUnsupportedError(txnErr)) throw txnErr;
        logger.debug('[fulfillSubscriptionPayment] MongoDB deployment does not support transactions. Executing recoverable idempotent flow.');
        return await executeFulfillmentWrites(null);
      } finally {
        await session.endSession();
      }
    };

    let finalSub;
    for (let attempt = 1; ; attempt += 1) {
      try {
        finalSub = await runFulfillment();
        break;
      } catch (err) {
        if (err?.code === 11000 && err.keyPattern?.razorpayPaymentId) {
          throw alreadyUsedError();
        }
        // Two first-time activations can both try to create the subscription: re-read and continue
        if (err?.code === 11000 && attempt < 3) continue;
        logger.error(`❌ Subscription payment fulfillment write error: ${err.message}`);
        throw err;
      }
    }

    logger.info(`✅ Subscription payment fulfilled for User ${order.userId} (Order: ${razorpayOrderId}, Plan: ${order.planCode})`);

    // Invalidate subscription cache for the user immediately on payment activation / renewal
    await this.invalidateSubscriptionCache(order.userId);

    return finalSub;
  },

  /**
   * Verify Razorpay Payment Signature & Activate Subscription
   */
  async verifyAndActivateSubscription(
    userId,
    { razorpayOrderId, razorpayPaymentId, razorpaySignature }
  ) {
    if (!userId) {
      throw new AppError('Authentication required to verify payment.', HTTP_STATUS.UNAUTHORIZED);
    }
    if (![razorpayOrderId, razorpayPaymentId, razorpaySignature].every((v) => v && typeof v === 'string')) {
      throw new AppError('Missing required Razorpay payment parameters (orderId, paymentId, signature)', HTTP_STATUS.BAD_REQUEST);
    }

    const order = await PaymentOrder.findOne({ razorpayOrderId });
    if (!order) {
      throw new AppError('Payment order record not found.', HTTP_STATUS.NOT_FOUND);
    }

    // Risk 1: Payment ownership verification
    if (order.userId.toString() !== userId.toString()) {
      logger.error(`❌ Security Violation: User ${userId} attempted to verify order ${razorpayOrderId} belonging to user ${order.userId}`);
      throw new AppError('Unauthorized: Payment order does not belong to the authenticated user.', HTTP_STATUS.FORBIDDEN);
    }

    const isValidSignature = razorpayService.verifySignature({
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    });

    if (!isValidSignature) {
      logger.error(`❌ Security Violation: Invalid Razorpay HMAC Signature submitted by User ${userId}`);
      throw new AppError('Razorpay payment signature verification failed. Invalid security token.', HTTP_STATUS.BAD_REQUEST);
    }

    // The signature proves Razorpay accepted this payment for this order. Also compare the live payment
    // record when Razorpay is reachable, so refunded, failed or mismatching payments are refused.
    if (order.status !== 'PAID') {
      let payment = null;
      try {
        const paymentsRes = await razorpayService.getOrderPayments(razorpayOrderId);
        payment = paymentsRes?.items?.find((p) => p.id === razorpayPaymentId) || null;
      } catch (err) {
        logger.warn(`[verifyPayment] Razorpay API unavailable for ${razorpayOrderId}, relying on signature: ${err.message}`);
      }
      if (payment) {
        this.assertPaymentMatchesOrder(order, payment, ['captured', 'authorized']);
      }
    }

    return await this.fulfillSubscriptionPayment({
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      expectedUserId: userId,
    });
  },

  /**
   * Mobile Return / Polling Helper: Check Razorpay Order Status Server-Side
   */
  async checkPaymentOrderStatus(userId, razorpayOrderId) {
    if (!razorpayOrderId) {
      throw new AppError('Razorpay order ID is required.', HTTP_STATUS.BAD_REQUEST);
    }

    const order = await PaymentOrder.findOne({ razorpayOrderId, userId });
    if (!order) {
      throw new AppError('Payment order not found for this user.', HTTP_STATUS.NOT_FOUND);
    }

    // 1. If already PAID in DB, return success (finishing an interrupted activation if there is one)
    if (order.status === 'PAID') {
      const activeSub = order.fulfillmentState === 'PENDING'
        ? await this.fulfillSubscriptionPayment({ razorpayOrderId, expectedUserId: userId })
        : await UserSubscription.findOne({ userId });
      return { isPaid: true, status: 'PAID', subscription: activeSub };
    }

    // 2. Query Razorpay API directly for order status
    try {
      const razorpayOrder = await razorpayService.getOrderDetails(razorpayOrderId);
      if (razorpayOrder && razorpayOrder.status === 'paid') {
        const paymentsRes = await razorpayService.getOrderPayments(razorpayOrderId);
        const capturedPayment = paymentsRes?.items?.find((p) => p.status === 'captured');
        this.assertPaymentMatchesOrder(order, capturedPayment);

        const activeSub = await this.fulfillSubscriptionPayment({
          razorpayOrderId,
          razorpayPaymentId: capturedPayment.id,
          expectedUserId: userId,
        });

        return { isPaid: true, status: 'PAID', subscription: activeSub };
      }
    } catch (err) {
      logger.warn(`[checkPaymentOrderStatus] Razorpay API query failed for ${razorpayOrderId}: ${err.message}`);
    }

    return { isPaid: false, status: order.status || 'PENDING' };
  },

  /**
   * Secure Razorpay Webhook Event Processing
   */
  async handleRazorpayWebhook(rawBody, signatureHeader) {
    if (!signatureHeader) {
      throw new AppError('Webhook signature header missing', HTTP_STATUS.BAD_REQUEST);
    }

    const isProduction = process.env.NODE_ENV === 'production' || envConfig.env === 'production' || process.env.APP_ENV === 'production';
    const webhookSecret = envConfig.razorpay?.webhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET;

    if (!webhookSecret) {
      if (isProduction) {
        logger.error('❌ Security Violation: RAZORPAY_WEBHOOK_SECRET is required in production. Refusing fallback to API key secret.');
        throw new AppError('Server misconfiguration: Dedicated RAZORPAY_WEBHOOK_SECRET is required in production.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
      }
      logger.error('❌ Webhook Processing Error: RAZORPAY_WEBHOOK_SECRET missing in environment.');
      throw new AppError('Webhook secret unconfigured', HTTP_STATUS.INTERNAL_SERVER_ERROR);
    }

    if (isProduction && (
      webhookSecret.toLowerCase().includes('dev_') ||
      webhookSecret.toLowerCase().includes('placeholder') ||
      webhookSecret.toLowerCase().includes('your_') ||
      webhookSecret.length < 16
    )) {
      logger.error('❌ Security Violation: Production RAZORPAY_WEBHOOK_SECRET must not use a development placeholder.');
      throw new AppError('Server misconfiguration: Dedicated production RAZORPAY_WEBHOOK_SECRET is required.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
    }

    const isValidSignature = razorpayService.verifyWebhookSignature({
      rawBody,
      signature: signatureHeader,
      webhookSecret,
    });

    if (!isValidSignature) {
      logger.error('❌ Security Alert: Invalid Webhook HMAC Signature received.');
      throw new AppError('Invalid webhook signature', HTTP_STATUS.BAD_REQUEST);
    }

    let payload;
    try {
      payload = typeof rawBody === 'string' ? JSON.parse(rawBody) : JSON.parse(rawBody.toString('utf-8'));
    } catch (_e) {
      throw new AppError('Invalid webhook JSON body', HTTP_STATUS.BAD_REQUEST);
    }

    const event = payload.event;
    logger.info(`📩 Received Valid Razorpay Webhook Event: ${event}`);

    if (event === 'payment.captured' || event === 'order.paid') {
      const paymentEntity = payload.payload?.payment?.entity;
      const razorpayOrderId = paymentEntity?.order_id || payload.payload?.order?.entity?.id;
      const razorpayPaymentId = paymentEntity?.id;

      if (razorpayOrderId) {
        logger.info(`⚡ Processing Webhook Payment Fulfillment -> Order: ${razorpayOrderId}, Payment: ${razorpayPaymentId}`);
        const order = await PaymentOrder.findOne({ razorpayOrderId });
        if (!order) {
          throw new AppError('Payment order record not found.', HTTP_STATUS.NOT_FOUND);
        }
        this.assertPaymentMatchesOrder(order, paymentEntity);
        await this.fulfillSubscriptionPayment({ razorpayOrderId, razorpayPaymentId });
      }
    } else if (event === 'payment.failed') {
      const paymentEntity = payload.payload?.payment?.entity;
      const razorpayOrderId = paymentEntity?.order_id;
      if (razorpayOrderId) {
        // Mark order as FAILED only if not already PAID
        await PaymentOrder.updateOne(
          { razorpayOrderId, status: { $nin: ['PAID', 'SUCCESS'] } },
          { $set: { status: 'FAILED' } }
        );
        // Atomically release the coupon reservation (at most once; never releases if already PAID)
        await this.releaseOrderCouponReservation({ razorpayOrderId });
      }
    }

    return { processed: true };
  },

  // Admin APIs: Free Manual Activation
  async adminActivateUserSubscription(adminUserId, { targetUserId, planCode, durationDays = 30, customDiscountTokens }) {
    await this.seedInitialPlans();
    const user = await User.findById(targetUserId);
    if (!user) {
      throw new AppError('Target user not found', HTTP_STATUS.NOT_FOUND);
    }

    const plan = await SubscriptionPlan.findOne({ code: planCode.toUpperCase() });
    if (!plan) {
      throw new AppError('Plan not found', HTTP_STATUS.NOT_FOUND);
    }

    const startDate = new Date();
    const expiryDate = new Date();
    expiryDate.setDate(startDate.getDate() + Number(durationDays));

    const tokenCount = customDiscountTokens !== undefined ? Number(customDiscountTokens) : plan.discountTokens;

    let sub = await UserSubscription.findOne({ userId: targetUserId });
    if (sub) {
      sub.subscriptionType = 'ADMIN_GRANTED';
      sub.planId = plan._id;
      sub.planCode = plan.code;
      sub.planName = plan.name;
      sub.status = 'ACTIVE';
      sub.subscriptionStatus = 'SUBSCRIPTION_ACTIVE';
      sub.startDate = startDate;
      sub.expiryDate = expiryDate;
      sub.discountTokensTotal = tokenCount;
      sub.discountTokensRemaining = tokenCount;
      sub.amountPaid = 0;
      sub.paymentStatus = 'ADMIN_GRANTED';
      sub.activatedByAdmin = true;
      sub.activationType = 'ADMIN_MANUAL';
      sub.activatedBy = adminUserId;
      await sub.save();
    } else {
      sub = await UserSubscription.create({
        userId: targetUserId,
        subscriptionType: 'ADMIN_GRANTED',
        planId: plan._id,
        planCode: plan.code,
        planName: plan.name,
        status: 'ACTIVE',
        subscriptionStatus: 'SUBSCRIPTION_ACTIVE',
        startDate,
        expiryDate,
        discountTokensTotal: tokenCount,
        discountTokensRemaining: tokenCount,
        amountPaid: 0,
        paymentStatus: 'ADMIN_GRANTED',
        activatedByAdmin: true,
        activationType: 'ADMIN_MANUAL',
        activatedBy: adminUserId,
      });
    }

    // Invalidate subscription cache for target user immediately on admin activation
    await this.invalidateSubscriptionCache(targetUserId);

    return sub;
  },

  async createCoupon(input, adminUser = null, req = null) {
    return couponService.createCoupon(input, adminUser, req);
  },

  async getAllCoupons(query = {}) {
    return couponService.listCoupons(query);
  },

  // Free Demo Request Flow
  async requestFreeDemo(userId, { requestedPlan = '1_MONTH' }) {
    const user = await User.findById(userId);
    if (!user) {
      throw new AppError('User account not found', HTTP_STATUS.NOT_FOUND);
    }

    const { DemoRequest } = await import('./demoRequest.model.js');
    const { SupportNotification } = await import('../admin/models/supportNotification.model.js');

    const validPlans = ['1_MONTH', '3_MONTHS', '6_MONTHS'];
    const normPlan = validPlans.includes(requestedPlan) ? requestedPlan : '1_MONTH';

    // One open request per shop: New, Contacted and Scheduled requests are still being handled
    let existingPending = await DemoRequest.findOne({ userId, status: { $in: ['PENDING', 'CONTACTED', 'SCHEDULED'] } });
    if (existingPending) {
      return existingPending;
    }

    const { ShopSettings } = await import('../settings/models/shopSettings.model.js');
    const shop = await ShopSettings.findOne({ userId: user._id }, 'shopName').lean();
    const demoReq = await DemoRequest.create({
      userId: user._id,
      userName: user.ownerName,
      userMobile: user.mobile,
      userEmail: user.email || '',
      shopName: shop?.shopName || '',
      requestedPlan: normPlan,
      status: 'PENDING',
      statusHistory: [{ from: null, to: 'PENDING', note: 'Requested by the shop', adminName: '', at: new Date() }],
    });

    try {
      await SupportNotification.create({
        ticketId: `DEMO-${demoReq._id.toString().slice(-6)}`,
        userId: user._id,
        userName: user.ownerName,
        userMobile: user.mobile,
        subject: `New Free Demo Request (${normPlan.replace('_', ' ')})`,
        isReadByAdmin: false,
      });
    } catch (_notifErr) {
      logger.debug(`Could not create SupportNotification for demo request: ${_notifErr?.message}`);
    }

    return demoReq;
  },

  async getDemoRequests(query = {}, adminUser = null) {
    const { demoRequestService } = await import('./demoRequest.service.js');
    return demoRequestService.list(typeof query === 'string' ? { status: query } : query, adminUser);
  },

  async approveDemoRequest(adminUser, requestId, { adminNotes = '' } = {}, req = null) {
    const { DemoRequest } = await import('./demoRequest.model.js');
    const { adminService } = await import('../admin/services/admin.service.js');

    const demoReq = await DemoRequest.findById(requestId);
    if (!demoReq) {
      throw new AppError('Demo request not found', HTTP_STATUS.NOT_FOUND);
    }

    const previousStatus = demoReq.status;
    if (!['PENDING', 'CONTACTED', 'SCHEDULED', 'COMPLETED'].includes(previousStatus)) {
      throw new AppError(`Demo request is already ${previousStatus}`, HTTP_STATUS.BAD_REQUEST);
    }
    // Claim the request first so two admins cannot both grant a demo for it
    const claimed = await DemoRequest.findOneAndUpdate(
      { _id: demoReq._id, status: previousStatus },
      { $set: { status: 'APPROVED' } },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      throw new AppError('Someone else changed this request. Reload and try again.', HTTP_STATUS.CONFLICT);
    }

    const subSettings = await getOrCreateSubscriptionSettings();
    const demoDays = Math.max(1, parseInt(subSettings?.demoSettings?.defaultDemoDays, 10) || 7);
    try {
      await adminService.grantCustomDemoSubscription({
        userId: demoReq.userId,
        demoDays,
        reason: `Approved Free Demo Request (${demoReq.requestedPlan})`,
        adminUser,
      });
    } catch (grantErr) {
      // Nothing was granted: put the request back as it was
      await DemoRequest.updateOne({ _id: demoReq._id, status: 'APPROVED' }, { $set: { status: previousStatus } });
      throw grantErr;
    }

    const note = typeof adminNotes === 'string' ? adminNotes.trim().slice(0, 1000) : '';
    await DemoRequest.updateOne(
      { _id: demoReq._id },
      {
        $set: {
          grantedByAdminId: adminUser.id || adminUser._id,
          grantedByAdminName: adminUser.ownerName || 'Admin',
          grantedAt: new Date(),
          adminNotes: note,
        },
        $push: {
          statusHistory: {
            from: previousStatus, to: 'APPROVED', note: `Demo subscription granted for ${demoDays} days`,
            adminId: adminUser._id, adminName: adminUser.ownerName || 'Admin', at: new Date(),
          },
        },
      }
    );

    await this.invalidateSubscriptionCache(demoReq.userId);
    const { logAdminAuditAction } = await import('../admin/services/admin.service.js');
    await logAdminAuditAction({
      adminId: adminUser._id, adminName: adminUser.ownerName, adminRole: adminUser.role,
      action: 'DEMO_REQUEST_APPROVED', targetType: 'DEMO_REQUEST', targetId: demoReq._id,
      targetName: demoReq.shopName || demoReq.userName,
      details: `Demo request approved: ${demoDays}-day demo subscription granted.`,
      oldValue: { status: previousStatus }, newValue: { status: 'APPROVED' }, req,
    });

    return DemoRequest.findById(demoReq._id);
  },

  async rejectDemoRequest(adminUser, requestId, { adminNotes = '' } = {}, req = null) {
    const { DemoRequest } = await import('./demoRequest.model.js');
    const demoReq = await DemoRequest.findById(requestId);
    if (!demoReq) {
      throw new AppError('Demo request not found', HTTP_STATUS.NOT_FOUND);
    }

    if (demoReq.status === 'APPROVED' || demoReq.status === 'REJECTED') {
      throw new AppError(`Demo request is already ${demoReq.status}`, HTTP_STATUS.BAD_REQUEST);
    }
    const { demoRequestService } = await import('./demoRequest.service.js');
    return demoRequestService.setStatus(requestId, { status: 'REJECTED', note: adminNotes }, adminUser, req);
  },
};

import mongoose from 'mongoose';

const userSubscriptionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
      index: true,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SubscriptionPlan',
      required: false,
    },
    planCode: {
      type: String,
      required: true,
    },
    planName: {
      type: String,
      required: true,
    },
    subscriptionType: {
      type: String,
      enum: ['SYSTEM_TRIAL', 'ADMIN_GRANTED', 'DEMO', 'PAID'],
      required: false,
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'EXPIRED', 'CANCELLED', 'INACTIVE', 'PAUSED', 'REVOKED'],
      default: 'ACTIVE',
      index: true,
    },
    subscriptionStatus: {
      type: String,
      enum: ['TRIAL_ACTIVE', 'TRIAL_EXPIRED', 'SUBSCRIPTION_ACTIVE', 'SUBSCRIPTION_EXPIRED', 'CANCELLED', 'INACTIVE'],
      default: 'TRIAL_ACTIVE',
      index: true,
    },
    startDate: {
      type: Date,
      default: Date.now,
    },
    expiryDate: {
      type: Date,
      required: true,
      index: true,
    },
    trialStartedAt: {
      type: Date,
      default: null,
    },
    trialExpiresAt: {
      type: Date,
      default: null,
      index: true,
    },
    discountTokensTotal: {
      type: Number,
      default: 0,
    },
    discountTokensRemaining: {
      type: Number,
      default: 0,
    },
    couponCode: {
      type: String,
      default: null,
    },
    amountPaid: {
      type: Number,
      default: 0,
    },
    paymentStatus: {
      type: String,
      enum: ['PENDING', 'SUCCESS', 'FAILED', 'ADMIN_GRANTED', 'DEMO'],
      default: 'SUCCESS',
    },
    razorpayOrderId: {
      type: String,
      default: null,
      index: true,
    },
    razorpayPaymentId: {
      type: String,
      default: null,
      index: true,
    },
    razorpaySignature: {
      type: String,
      default: null,
    },
    // Every Razorpay order already applied to this subscription (each may extend it only once)
    appliedOrderIds: {
      type: [String],
      default: [],
    },
    activatedByAdmin: {
      type: Boolean,
      default: false,
    },
    activationType: {
      type: String,
      enum: ['ONLINE_PAYMENT', 'ADMIN_MANUAL'],
      default: 'ONLINE_PAYMENT',
    },
    activatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

userSubscriptionSchema.index({ paymentStatus: 1, createdAt: -1 });
userSubscriptionSchema.index({ status: 1, expiryDate: 1 });

export const UserSubscription = mongoose.model('UserSubscription', userSubscriptionSchema);

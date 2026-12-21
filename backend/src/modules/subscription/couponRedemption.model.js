import mongoose from 'mongoose';

// One row per paid order that used a coupon. Written when the payment is fulfilled.
const couponRedemptionSchema = new mongoose.Schema(
  {
    couponId: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon', default: null, index: true },
    code: { type: String, required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    paymentOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentOrder', required: true },
    razorpayOrderId: { type: String, required: true },
    subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserSubscription', default: null },
    planCode: { type: String, default: '' },
    originalAmount: { type: Number, default: null },
    discountAmount: { type: Number, default: 0 },
    finalAmount: { type: Number, required: true },
    redeemedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

// A paid order is redeemed once
couponRedemptionSchema.index({ paymentOrderId: 1 }, { unique: true, name: 'uniq_redemption_order' });
couponRedemptionSchema.index({ couponId: 1, redeemedAt: -1 });

export const CouponRedemption = mongoose.model('CouponRedemption', couponRedemptionSchema);

import mongoose from 'mongoose';

// How many times one shop has used one coupon: paid redemptions plus open checkouts.
// The unique index lets the per-shop limit be enforced with one atomic upsert.
const couponUserUsageSchema = new mongoose.Schema(
  {
    couponId: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    usedCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

couponUserUsageSchema.index({ couponId: 1, userId: 1 }, { unique: true, name: 'uniq_coupon_user' });

export const CouponUserUsage = mongoose.model('CouponUserUsage', couponUserUsageSchema);

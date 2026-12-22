import mongoose from 'mongoose';

const couponSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 200,
    },
    // FLAT is shown as "Fixed amount" in the Admin Panel
    discountType: {
      type: String,
      enum: ['PERCENTAGE', 'FLAT'],
      required: true,
    },
    discountValue: {
      type: Number,
      required: true,
      min: 0,
    },
    // Largest discount in rupees a PERCENTAGE coupon can give. null = no cap.
    maxDiscountAmount: {
      type: Number,
      default: null,
      min: 0,
    },
    // Smallest plan price (rupees) the coupon applies to. null = any price.
    minAmount: {
      type: Number,
      default: null,
      min: 0,
    },
    startsAt: {
      type: Date,
      default: null,
    },
    validUntil: {
      type: Date,
      default: null,
    },
    // Total redemptions allowed across all shops. null = unlimited.
    maxUses: {
      type: Number,
      default: null,
    },
    // Redemptions allowed per shop. null = unlimited.
    perUserLimit: {
      type: Number,
      default: null,
    },
    // Plan codes the coupon is limited to. Empty = every plan.
    applicablePlanCodes: {
      type: [String],
      default: [],
    },
    // Paid redemptions plus checkouts holding a reservation
    usedCount: {
      type: Number,
      default: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdBy: {
      adminId: { type: mongoose.Schema.Types.ObjectId, default: null },
      adminName: { type: String, default: '' },
    },
    updatedBy: {
      adminId: { type: mongoose.Schema.Types.ObjectId, default: null },
      adminName: { type: String, default: '' },
    },
  },
  {
    timestamps: true,
  }
);

couponSchema.index({ isActive: 1, createdAt: -1 });

export const Coupon = mongoose.model('Coupon', couponSchema);

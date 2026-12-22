import mongoose from 'mongoose';

const paymentOrderSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    razorpayOrderId: {
      type: String,
      required: true,
      unique: true,
    },
    planCode: {
      type: String,
      required: true,
    },
    planName: {
      type: String,
      required: true,
    },
    months: {
      type: Number,
      required: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: 'INR',
    },
    couponCode: {
      type: String,
      default: null,
    },
    couponReserved: {
      type: Boolean,
      default: false,
    },
    couponId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Coupon',
      default: null,
    },
    // true while this order holds one of the shop's per-coupon uses
    couponUserReserved: {
      type: Boolean,
      default: false,
    },
    // Plan price before the coupon, and the discount the server calculated
    originalAmount: {
      type: Number,
      default: null,
    },
    discountAmount: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      enum: ['CREATED', 'PAID', 'FAILED', 'CANCELLED'],
      default: 'CREATED',
      index: true,
    },
    razorpayPaymentId: {
      type: String,
      default: null,
      sparse: true,
      index: true,
    },
    razorpaySignature: {
      type: String,
      default: null,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    // PENDING: paid, activation not finished yet. DONE: already applied to the subscription.
    // Not set on orders created before this field existed.
    fulfillmentState: {
      type: String,
      enum: ['PENDING', 'DONE'],
    },
    fulfilledAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

paymentOrderSchema.index({ userId: 1, createdAt: -1 });
paymentOrderSchema.index({ couponCode: 1, createdAt: -1 });
// One Razorpay payment can pay for one order only
paymentOrderSchema.index(
  { razorpayPaymentId: 1 },
  {
    name: 'uniq_razorpayPaymentId',
    unique: true,
    partialFilterExpression: { razorpayPaymentId: { $type: 'string' } },
  }
);

export const PaymentOrder = mongoose.model('PaymentOrder', paymentOrderSchema);

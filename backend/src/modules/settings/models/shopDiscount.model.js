import mongoose from 'mongoose';

const shopDiscountSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    discountType: {
      type: String,
      enum: ['percentage', 'amount'],
      default: 'percentage',
    },
    discountValue: {
      type: Number,
      default: 0,
      min: 0,
    },
    isEnabled: {
      type: Boolean,
      default: false,
    },
    startDate: {
      type: Date,
      default: null,
    },
    endDate: {
      type: Date,
      default: null,
    },
    applicabilityMode: {
      type: String,
      enum: ['ALL_PRODUCTS', 'SELECTED_CATEGORIES', 'EXCLUDE_PRODUCT_DISCOUNT'],
      default: 'ALL_PRODUCTS',
    },
    applicableCategories: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Category',
      },
    ],
    notes: {
      type: String,
      default: '',
      trim: true,
    },
  },
  { timestamps: true }
);

export const ShopDiscount = mongoose.model('ShopDiscount', shopDiscountSchema);

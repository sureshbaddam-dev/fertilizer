import mongoose from 'mongoose';

const purchaseItemSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    purchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Purchase',
      required: true,
      index: true,
    },
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      required: true,
      index: true,
    },
    productCode: { type: String, default: '' },
    productName: { type: String, default: '' },
    brandName: { type: String, default: '' },
    categoryName: { type: String, default: '' },
    unitName: { type: String, default: 'Unit' },
    hsnCode: { type: String, default: '' },
    batchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ProductBatch',
      required: false,
      default: null,
    },
    batchNumber: {
      type: String,
      required: false,
      default: null,
    },
    mfgDate: Date,
    expiryDate: Date,
    quantity: {
      type: Number,
      required: true,
      min: 1,
    },
    purchaseRate: {
      type: Number,
      required: true,
    },
    mrp: {
      type: Number,
      required: true,
    },
    sellingPrice: {
      type: Number,
      required: true,
    },
    discountPercent: {
      type: Number,
      default: 0,
    },
    discountAmount: {
      type: Number,
      default: 0,
    },
    gstPercent: {
      type: Number,
      default: 0,
    },
    cgstAmount: { type: Number, default: 0 },
    sgstAmount: { type: Number, default: 0 },
    igstAmount: { type: Number, default: 0 },
    taxAmount: {
      type: Number,
      default: 0,
    },
    taxableAmount: {
      type: Number,
      default: 0,
    },
    lineTotal: {
      type: Number,
      default: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

purchaseItemSchema.index({ userId: 1, purchaseId: 1, isDeleted: 1 });
purchaseItemSchema.index({ userId: 1, productId: 1, isDeleted: 1 });

export const PurchaseItem = mongoose.model('PurchaseItem', purchaseItemSchema);

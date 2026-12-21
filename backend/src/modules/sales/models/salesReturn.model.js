import mongoose from 'mongoose';
import { RECEIPT_PAYMENT_MODES } from '../../../common/paymentModes.js';

const returnAllocationSchema = new mongoose.Schema({
  batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductBatch', default: null },
  batchNumber: { type: String, default: '' },
  quantity: { type: Number, required: true },
}, { _id: false });

const returnItemSchema = new mongoose.Schema({
  invoiceItemId: { type: mongoose.Schema.Types.ObjectId, required: true },
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
  productName: { type: String, required: true },
  hsnCode: { type: String, default: '' },
  unitName: { type: String, default: 'Unit' },
  quantity: { type: Number, required: true, min: 0.001 },
  unitPrice: { type: Number, required: true, min: 0 },
  discountAmount: { type: Number, default: 0 },
  billDiscountAmount: { type: Number, default: 0 },
  taxableAmount: { type: Number, default: 0 },
  gstRate: { type: Number, default: 0 },
  cgstAmount: { type: Number, default: 0 },
  sgstAmount: { type: Number, default: 0 },
  igstAmount: { type: Number, default: 0 },
  gstAmount: { type: Number, default: 0 },
  lineTotal: { type: Number, default: 0 },
  batchAllocations: [returnAllocationSchema],
}, { _id: true });

/**
 * Credit note for goods returned by a customer. The original invoice is never edited or deleted;
 * it only records how much has been returned (returnedAmount, items.returnedQuantity).
 */
const salesReturnSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    creditNoteNumber: { type: String, required: true },
    date: { type: Date, default: Date.now },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'SalesInvoice', required: true },
    invoiceNumber: { type: String, required: true },
    invoiceDate: { type: Date },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    customerType: { type: String, default: 'GENERAL' },
    customerName: { type: String, default: '' },
    customerMobile: { type: String, default: '' },
    reason: { type: String, required: true, trim: true },
    items: { type: [returnItemSchema], validate: [(v) => v.length > 0, 'A return needs at least one item'] },
    gstType: { type: String, enum: ['CGST_SGST', 'IGST'], default: 'CGST_SGST' },
    subtotal: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    taxableAmount: { type: Number, default: 0 },
    cgstAmount: { type: Number, default: 0 },
    sgstAmount: { type: Number, default: 0 },
    igstAmount: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    roundOff: { type: Number, default: 0 },
    totalAmount: { type: Number, required: true, min: 0 },
    // How the credit was used: first the bill's open due, then a cash refund, the rest stays as advance
    adjustedAgainstDue: { type: Number, default: 0 },
    refundAmount: { type: Number, default: 0 },
    refundMode: { type: String, enum: RECEIPT_PAYMENT_MODES, default: 'Cash' },
    creditToAdvance: { type: Number, default: 0 },
    idempotencyKey: { type: String, default: null },
    createdBy: { type: String, default: '' },
  },
  { timestamps: true }
);

salesReturnSchema.index({ userId: 1, creditNoteNumber: 1 }, { unique: true });
salesReturnSchema.index({ userId: 1, invoiceId: 1 });
salesReturnSchema.index({ userId: 1, customerId: 1, date: -1 });
salesReturnSchema.index({ userId: 1, date: -1 });

export const SalesReturn = mongoose.model('SalesReturn', salesReturnSchema);

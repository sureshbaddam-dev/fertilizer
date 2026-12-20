import mongoose from 'mongoose';
import { INVOICE_PAYMENT_MODES } from '../../../common/paymentModes.js';

const batchAllocationSchema = new mongoose.Schema({
  batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductBatch' },
  batchNumber: { type: String, default: '' },
  quantity: { type: Number, default: 0 },
  purchaseRate: { type: Number, default: 0 },
  sellingPrice: { type: Number, default: 0 },
});

const salesInvoiceItemSchema = new mongoose.Schema({
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
  productCode: { type: String, default: '' },
  productName: { type: String, required: true },
  brandName: { type: String, default: '' },
  categoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Category', default: null },
  categoryName: { type: String, default: '' },
  unitName: { type: String, default: 'Unit' },
  unit: { type: String, default: 'Unit' },
  hsnCode: { type: String, default: '' },
  batchNumber: { type: String, default: '' },
  batchAllocations: [batchAllocationSchema],
  // Whole units unless the product's unit allows decimals (checked when billing)
  quantity: { type: Number, required: true, min: [0.001, 'Quantity must be more than zero'] },
  unitPrice: { type: Number, required: true, min: 0 },
  purchaseCostRate: { type: Number, default: 0 },
  discount: { type: Number, default: 0 },
  discountType: { type: String, default: 'Percentage' },
  discountPct: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  discVal: { type: Number, default: 0 },
  discType: { type: String, default: 'Percentage' },
  gstRate: { type: Number, default: 0 },
  gstAmount: { type: Number, default: 0 },
  taxAmount: { type: Number, default: 0 },
  taxableAmount: { type: Number, default: 0 },
  billDiscountAmount: { type: Number, default: 0 },
  shopDiscountEligible: { type: Boolean, default: true },
  cgstAmount: { type: Number, default: 0 },
  sgstAmount: { type: Number, default: 0 },
  igstAmount: { type: Number, default: 0 },
  lineTotal: { type: Number, default: 0 },
  // Quantity of this line already taken back on credit notes
  returnedQuantity: { type: Number, default: 0 },
  lineProfit: { type: Number, default: 0 },
  totalAmount: { type: Number, required: true, min: 0 },
});

const salesInvoiceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    invoiceNumber: { type: String, required: true },
    date: { type: Date, default: Date.now },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null, index: true },
    customerType: { type: String, enum: ['ADDED', 'GENERAL'], default: 'GENERAL', index: true },
    customerName: { type: String, required: true, index: true },
    customerMobile: { type: String, default: '', index: true },
    customerAddress: { type: String, default: '' },
    items: [salesInvoiceItemSchema],
    subtotal: { type: Number, default: 0 },
    productDiscountAmount: { type: Number, default: 0 },
    billDiscount: { type: Number, default: 0 },
    billDiscountType: { type: String, default: 'amount' },
    billDiscountAmount: { type: Number, default: 0 },
    billDiscountSource: { type: String, enum: ['none', 'shop', 'manual'], default: 'none' },
    shopDiscountAmount: { type: Number, default: 0 },
    shopDiscountSnapshot: {
      discountType: { type: String, default: '' },
      discountValue: { type: Number, default: 0 },
      applicabilityMode: { type: String, default: 'ALL_PRODUCTS' },
      notes: { type: String, default: '' },
    },
    discountAmount: { type: Number, default: 0 },
    taxableAmount: { type: Number, default: 0 },
    gstRate: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    // true when the entered prices already contained GST (shop setting at billing time)
    pricesIncludeGst: { type: Boolean, default: false },
    gstType: { type: String, enum: ['CGST_SGST', 'IGST'], default: 'CGST_SGST' },
    // GST identities as they were when the bill was made, for the printed tax invoice. Bills saved
    // before these existed do not have them; their print falls back to the current shop/customer record.
    sellerGstin: { type: String },
    sellerState: { type: String },
    customerGstin: { type: String },
    customerState: { type: String },
    cgstAmount: { type: Number, default: 0 },
    sgstAmount: { type: Number, default: 0 },
    igstAmount: { type: Number, default: 0 },
    // Bill total rounded to the rupee: totalAmount = taxableAmount + taxAmount + roundOff
    roundOff: { type: Number, default: 0 },
    // Sum of credit notes against this invoice (the invoice itself is never changed by a return)
    returnedAmount: { type: Number, default: 0 },
    returnStatus: { type: String, enum: ['NONE', 'PARTIAL', 'FULL'], default: 'NONE' },
    totalAmount: { type: Number, required: true, min: 0 },
    grandTotal: { type: Number, default: 0 },
    paidAmount: { type: Number, default: 0 },
    // Part of the total settled from the customer's advance or other money not paid for this bill
    advanceAdjusted: { type: Number, default: 0 },
    // true: what was paid is recorded as separate customer payments (bills from before that rely on paidAmount)
    paymentsTracked: { type: Boolean },
    dueAmount: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['Paid', 'Partial', 'Due', 'Unpaid', 'Cancelled'],
      default: 'Due',
      index: true,
    },
    dueStatus: {
      type: String,
      enum: ['No Due', 'Due In 30 Days', 'Overdue'],
      default: 'No Due',
    },
    paymentMode: {
      type: String,
      enum: INVOICE_PAYMENT_MODES,
      default: 'Cash',
      index: true,
    },
    notes: { type: String, default: '' },
    idempotencyKey: { type: String, default: null, index: true },
    isStockDeducted: { type: Boolean, default: true },
    isDeleted: { type: Boolean, default: false },
    cancelledAt: { type: Date, default: null },
    cancellationReason: { type: String, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Virtual for grandTotal backward compatibility
salesInvoiceSchema.virtual('invoiceGrandTotal').get(function () {
  return this.grandTotal || this.totalAmount || 0;
});

salesInvoiceSchema.index({ userId: 1, invoiceNumber: 1 }, { unique: true });
salesInvoiceSchema.index({ userId: 1, date: -1, createdAt: -1 });
salesInvoiceSchema.index({ userId: 1, customerId: 1, status: 1 });
salesInvoiceSchema.index({ userId: 1, isDeleted: 1, customerType: 1 });
salesInvoiceSchema.index({ userId: 1, customerName: 1 });
salesInvoiceSchema.index({ userId: 1, 'items.productId': 1 });

export const SalesInvoice = mongoose.model('SalesInvoice', salesInvoiceSchema);

import mongoose from 'mongoose';
import { RECEIPT_PAYMENT_MODES } from '../../../common/paymentModes.js';

const customerPaymentSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    customerName: { type: String, required: true },
    customerMobile: { type: String, default: '' },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'SalesInvoice', default: null, index: true },
    invoiceNumber: { type: String, default: '', index: true },
    amount: { type: Number, required: true, min: 0 },
    paymentMode: { type: String, enum: RECEIPT_PAYMENT_MODES, default: 'Cash' },
    refNo: { type: String, required: true, index: true },
    paymentType: {
      type: String,
      enum: ['INVOICE_PAYMENT', 'OPENING_BALANCE_PAYMENT', 'GENERAL_PAYMENT', 'ADVANCE'],
      default: 'INVOICE_PAYMENT',
      index: true,
    },
    notes: { type: String, default: '' },
    date: { type: Date, default: Date.now },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

customerPaymentSchema.index({ userId: 1, customer: 1, createdAt: -1 });
customerPaymentSchema.index({ userId: 1, isDeleted: 1, createdAt: -1 });
customerPaymentSchema.index({ userId: 1, customer: 1, isDeleted: 1, createdAt: -1 });
customerPaymentSchema.index({ userId: 1, customerMobile: 1, isDeleted: 1 });

export const CustomerPayment = mongoose.model('CustomerPayment', customerPaymentSchema);


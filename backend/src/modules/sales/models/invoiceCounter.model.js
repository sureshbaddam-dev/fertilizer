import mongoose from 'mongoose';

const invoiceCounterSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    prefix: {
      type: String,
      required: true,
      trim: true,
    },
    period: {
      type: String,
      required: true,
      trim: true,
    },
    seq: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  }
);

// Compound unique index ensuring each tenant has exactly one atomic sequence per shopLetter prefix and YYMM period
invoiceCounterSchema.index({ userId: 1, prefix: 1, period: 1 }, { unique: true });

export const InvoiceCounter = mongoose.model('InvoiceCounter', invoiceCounterSchema);


import mongoose from 'mongoose';

const demoRequestSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    userName: {
      type: String,
      required: true,
      trim: true,
    },
    userMobile: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    userEmail: {
      type: String,
      default: '',
      trim: true,
    },
    shopName: {
      type: String,
      default: '',
      trim: true,
    },
    requestedPlan: {
      type: String,
      enum: ['1_MONTH', '3_MONTHS', '6_MONTHS'],
      required: true,
    },
    status: {
      type: String,
      // PENDING is shown as "New". APPROVED means a demo subscription was granted.
      enum: ['PENDING', 'CONTACTED', 'SCHEDULED', 'COMPLETED', 'APPROVED', 'REJECTED'],
      default: 'PENDING',
      index: true,
    },
    grantedByAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    grantedByAdminName: {
      type: String,
      default: '',
    },
    grantedAt: {
      type: Date,
      default: null,
    },
    adminNotes: {
      type: String,
      default: '',
    },
    assignedTo: {
      adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      adminName: { type: String, default: '' },
      assignedAt: { type: Date, default: null },
    },
    scheduledAt: {
      type: Date,
      default: null,
    },
    // Internal notes: visible to admins only
    notes: [
      {
        text: { type: String, required: true, maxlength: 1000 },
        adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        adminName: { type: String, default: '' },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    statusHistory: [
      {
        from: { type: String, default: null },
        to: { type: String, required: true },
        note: { type: String, default: '' },
        adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        adminName: { type: String, default: '' },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  {
    timestamps: true,
  }
);

demoRequestSchema.index({ status: 1, createdAt: -1 });
demoRequestSchema.index({ 'assignedTo.adminId': 1, createdAt: -1 });

export const DemoRequest = mongoose.model('DemoRequest', demoRequestSchema);

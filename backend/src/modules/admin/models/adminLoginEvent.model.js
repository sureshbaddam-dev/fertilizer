import mongoose from 'mongoose';

// One Admin Panel sign-in attempt. Never holds passwords or tokens. Kept for 180 days.
const adminLoginEventSchema = new mongoose.Schema(
  {
    outcome: { type: String, enum: ['SUCCESS', 'FAILED'], required: true, index: true },
    // INVALID_CREDENTIALS, ACCOUNT_DISABLED, NOT_ADMIN, NOT_PROVISIONED, SERVER_ERROR
    reason: { type: String, default: '' },
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    adminName: { type: String, default: '' },
    adminRole: { type: String, default: '' },
    // The admin's e-mail, mobile or configured username; masked when it matches no admin
    identifier: { type: String, default: '' },
    ipAddress: { type: String, default: '' },
    userAgent: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

adminLoginEventSchema.index({ createdAt: -1 });
adminLoginEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60, name: 'ttl_180_days' });

export const AdminLoginEvent = mongoose.model('AdminLoginEvent', adminLoginEventSchema);

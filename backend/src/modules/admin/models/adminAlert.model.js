import mongoose from 'mongoose';

// Problems the admins must see (a failed or skipped backup, a backup that failed its check). Kept 90 days.
const adminAlertSchema = new mongoose.Schema(
  {
    type: { type: String, required: true, index: true }, // e.g. BACKUP_FAILED, BACKUP_SKIPPED, BACKUP_VERIFY_FAILED
    severity: { type: String, enum: ['INFO', 'WARNING', 'CRITICAL'], default: 'WARNING' },
    title: { type: String, required: true },
    message: { type: String, required: true },
    relatedId: { type: String, default: null },
    isRead: { type: Boolean, default: false },
    emailStatus: { type: String, enum: ['NOT_CONFIGURED', 'SENT', 'FAILED'], default: 'NOT_CONFIGURED' },
  },
  { timestamps: true }
);
adminAlertSchema.index({ isRead: 1, createdAt: -1 });
adminAlertSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

export const AdminAlert = mongoose.models.AdminAlert || mongoose.model('AdminAlert', adminAlertSchema);

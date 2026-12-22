import mongoose from 'mongoose';

const restoreHistorySchema = new mongoose.Schema(
  {
    restoreId: { type: String, required: true, unique: true },
    // FULL: records put back by ID (whole system or one shop). SHOP_MERGE: one shop's missing records added to a chosen shop.
    mode: { type: String, enum: ['FULL', 'SHOP_MERGE'], default: 'FULL' },
    sourceBackupId: { type: String, required: true, index: true },
    sourceUserId: { type: String, default: '' },
    sourceUserName: { type: String, default: '' },
    usedTransaction: { type: Boolean, default: null },
    safetyBackupId: { type: String, default: '' },
    targetUserId: { type: String, default: 'ALL' },
    targetUserName: { type: String, default: 'All Users' },
    targetUserMobile: { type: String, default: '' },
    ticketId: { type: String, default: '' },
    status: {
      type: String,
      enum: ['PREVIEW', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'PARTIAL'],
      default: 'IN_PROGRESS',
    },
    startedAt: { type: Date, default: Date.now },
    heartbeatAt: { type: Date },
    completedAt: { type: Date },
    createdByAdminId: { type: String, default: 'SYSTEM' },
    createdByAdminName: { type: String, default: 'System Admin' },
    summary: {
      totalAnalyzed: { type: Number, default: 0 },
      totalMissing: { type: Number, default: 0 },
      totalRestored: { type: Number, default: 0 },
      totalSkipped: { type: Number, default: 0 },
      totalFailed: { type: Number, default: 0 },
      totalExisting: { type: Number, default: 0 },
      totalConflicts: { type: Number, default: 0 },
      totalUnresolved: { type: Number, default: 0 },
    },
    collectionResults: [
      {
        collectionName: String,
        label: String,
        missingCount: Number,
        restoredCount: Number,
        skippedCount: Number,
        failedCount: Number,
        existingCount: Number,
        conflictCount: Number,
        unresolvedCount: Number,
      },
    ],
    errorMessage: { type: String, default: '' },
  },
  { timestamps: true }
);

export const RestoreHistory = mongoose.models.RestoreHistory || mongoose.model('RestoreHistory', restoreHistorySchema);

export const getRestoreHistoryModel = (backupConn) => {
  return backupConn.models.RestoreHistory || backupConn.model('RestoreHistory', restoreHistorySchema);
};

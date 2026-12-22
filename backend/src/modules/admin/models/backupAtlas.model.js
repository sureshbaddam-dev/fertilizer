import mongoose from 'mongoose';

const backupMetadataSchema = new mongoose.Schema(
  {
    backupId: { type: String, required: true, unique: true },
    sourceDatabase: { type: String, default: 'MAIN' },
    destinationDatabase: { type: String, default: 'BACKUP' },
    status: {
      type: String,
      enum: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED'],
      default: 'PENDING',
    },
    // MANUAL (an admin), SCHEDULED (daily job), SAFETY (taken before a restore), SHOP (one shop only)
    backupType: { type: String, enum: ['MANUAL', 'SCHEDULED', 'SAFETY', 'SHOP'], default: 'MANUAL', index: true },
    scope: { type: String, enum: ['FULL', 'SHOP'], default: 'FULL' },
    targetUserId: { type: String, default: null, index: true },
    targetShopName: { type: String, default: '' },
    // Day (India time, YYYY-MM-DD) a scheduled backup belongs to: at most one per day, even with several servers
    scheduledDateKey: { type: String, default: undefined },
    // 2: streamed into checksummed chunks. Older backups (1) have counts only.
    formatVersion: { type: Number, default: 1 },
    createdByAdminId: { type: String, default: 'SYSTEM' },
    createdByAdminName: { type: String, default: 'System Admin' },
    collectionsCount: { type: Number, default: 0 },
    totalRecordsCount: { type: Number, default: 0 },
    sizeBytes: { type: Number, default: 0 },
    sizeFormatted: { type: String, default: '0 KB' },
    isChunked: { type: Boolean, default: false },
    chunkCount: { type: Number, default: 0 },
    checksum: { type: String, default: '' },
    collectionStats: [
      {
        _id: false,
        collectionName: String,
        recordCount: Number,
        sizeBytes: Number,
        chunkCount: Number,
        sha256: String,
      },
    ],
    verification: {
      status: { type: String, enum: ['NOT_VERIFIED', 'PASSED', 'FAILED'], default: 'NOT_VERIFIED' },
      method: { type: String, default: '' },
      verifiedAt: { type: Date },
      message: { type: String, default: '' },
    },
    heartbeatAt: { type: Date },
    errorMessage: { type: String, default: '' },
    completedAt: { type: Date },
  },
  { timestamps: true }
);
backupMetadataSchema.index({ scheduledDateKey: 1 }, { unique: true, partialFilterExpression: { scheduledDateKey: { $type: 'string' } } });
backupMetadataSchema.index({ status: 1, createdAt: -1 });

const backupSnapshotSchema = new mongoose.Schema(
  {
    backupId: { type: String, required: true, unique: true },
    snapshotData: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  { timestamps: true }
);

const backupChunkSchema = new mongoose.Schema(
  {
    backupId: { type: String, required: true, index: true },
    chunkIndex: { type: Number, required: true },
    totalChunks: { type: Number, required: true },
    payloadJson: { type: String, required: true },
    sizeBytes: { type: Number, default: 0 },
    // Format 2: each chunk holds part of one collection
    collectionName: { type: String },
    recordCount: { type: Number },
    sha256: { type: String },
  },
  { timestamps: true }
);

backupChunkSchema.index({ backupId: 1, chunkIndex: 1 }, { unique: true });

// One document per kind of job ("backup-job", "restore-job"). Whoever holds it renews it while working;
// a holder that stops renewing (crash, restart) loses it after the lease, and the job is marked interrupted.
const backupLockSchema = new mongoose.Schema(
  {
    _id: { type: String },
    ownerId: { type: String, required: true },
    jobId: { type: String, required: true },
    acquiredAt: { type: Date, required: true },
    heartbeatAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false }
);

export const BackupMetadata = mongoose.models.BackupMetadata || mongoose.model('BackupMetadata', backupMetadataSchema);
export const BackupSnapshot = mongoose.models.BackupSnapshot || mongoose.model('BackupSnapshot', backupSnapshotSchema);
export const BackupChunk = mongoose.models.BackupChunk || mongoose.model('BackupChunk', backupChunkSchema);

export const getBackupModels = (backupConn) => {
  const MetadataModel = backupConn.models.BackupMetadata || backupConn.model('BackupMetadata', backupMetadataSchema);
  const SnapshotModel = backupConn.models.BackupSnapshot || backupConn.model('BackupSnapshot', backupSnapshotSchema);
  const ChunkModel = backupConn.models.BackupChunk || backupConn.model('BackupChunk', backupChunkSchema);
  const LockModel = backupConn.models.BackupLock || backupConn.model('BackupLock', backupLockSchema);
  return { MetadataModel, SnapshotModel, ChunkModel, LockModel };
};

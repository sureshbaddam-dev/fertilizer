import mongoose from 'mongoose';

const backupMetadataSchema = new mongoose.Schema(
  {
    backupId: { type: String, required: true, unique: true },
    sourceDatabase: { type: String, default: 'MAIN' },
    destinationDatabase: { type: String, default: 'BACKUP' },
    status: {
      type: String,
      enum: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED'],
      default: 'PENDING',
    },
    createdByAdminId: { type: String, default: 'SYSTEM' },
    createdByAdminName: { type: String, default: 'System Admin' },
    collectionsCount: { type: Number, default: 0 },
    totalRecordsCount: { type: Number, default: 0 },
    sizeBytes: { type: Number, default: 0 },
    sizeFormatted: { type: String, default: '0 KB' },
    isChunked: { type: Boolean, default: false },
    chunkCount: { type: Number, default: 0 },
    collectionStats: [
      {
        collectionName: String,
        recordCount: Number,
        sizeBytes: Number,
      },
    ],
    errorMessage: { type: String, default: '' },
    completedAt: { type: Date },
  },
  { timestamps: true }
);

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
  },
  { timestamps: true }
);

backupChunkSchema.index({ backupId: 1, chunkIndex: 1 }, { unique: true });

export const BackupMetadata = mongoose.models.BackupMetadata || mongoose.model('BackupMetadata', backupMetadataSchema);
export const BackupSnapshot = mongoose.models.BackupSnapshot || mongoose.model('BackupSnapshot', backupSnapshotSchema);
export const BackupChunk = mongoose.models.BackupChunk || mongoose.model('BackupChunk', backupChunkSchema);

export const getBackupModels = (backupConn) => {
  const MetadataModel = backupConn.models.BackupMetadata || backupConn.model('BackupMetadata', backupMetadataSchema);
  const SnapshotModel = backupConn.models.BackupSnapshot || backupConn.model('BackupSnapshot', backupSnapshotSchema);
  const ChunkModel = backupConn.models.BackupChunk || backupConn.model('BackupChunk', backupChunkSchema);
  return { MetadataModel, SnapshotModel, ChunkModel };
};

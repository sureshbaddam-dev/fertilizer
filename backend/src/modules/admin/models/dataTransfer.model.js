import mongoose from 'mongoose';

// One COPY of a shop's business records into another shop. The source is never changed.
// createdIds lists every record the copy inserted, so an undo removes exactly those.
const dataTransferSchema = new mongoose.Schema(
  {
    transferId: { type: String, required: true, unique: true },
    sourceUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    destinationUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sourceLabel: { type: String, default: '' },
    destinationLabel: { type: String, default: '' },
    status: { type: String, enum: ['RUNNING', 'COMPLETED', 'FAILED', 'UNDONE'], default: 'RUNNING', index: true },
    usedTransaction: { type: Boolean, default: false },
    safetyBackupId: { type: String, default: null },
    counts: { type: mongoose.Schema.Types.Mixed, default: {} }, // { collection: { copied, linked, skipped } }
    totalCopied: { type: Number, default: 0 },
    createdIds: { type: mongoose.Schema.Types.Mixed, default: {} }, // { collection: [ObjectId] }
    errorMessage: { type: String, default: '' },
    startedBy: { adminId: { type: mongoose.Schema.Types.ObjectId, default: null }, adminName: { type: String, default: '' } },
    completedAt: { type: Date, default: null },
    undoneAt: { type: Date, default: null },
    undoneBy: { adminId: { type: mongoose.Schema.Types.ObjectId, default: null }, adminName: { type: String, default: '' } },
  },
  { timestamps: true, minimize: false }
);

dataTransferSchema.index({ createdAt: -1 });

export const DataTransfer = mongoose.model('DataTransfer', dataTransferSchema);

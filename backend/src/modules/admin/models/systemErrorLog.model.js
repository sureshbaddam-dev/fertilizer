import mongoose from 'mongoose';

// Unexpected server errors (5xx), for System Health. The message is redacted before saving;
// no request bodies, headers or stack traces are stored. Kept for 30 days.
const systemErrorLogSchema = new mongoose.Schema(
  {
    statusCode: { type: Number, required: true },
    name: { type: String, default: 'Error' },
    message: { type: String, default: '' },
    method: { type: String, default: '' },
    path: { type: String, default: '' },
    requestId: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

systemErrorLogSchema.index({ createdAt: -1 });
systemErrorLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60, name: 'ttl_30_days' });

export const SystemErrorLog = mongoose.model('SystemErrorLog', systemErrorLogSchema);

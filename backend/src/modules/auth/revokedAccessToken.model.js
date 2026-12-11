import mongoose from 'mongoose';

// Logged-out access tokens, by SHA-256 hash only. Kept in MongoDB as well as Redis so a logout
// still holds on every server while Redis is down, after Redis comes back, and after a restart.
// MongoDB removes each record once the token would have expired anyway (TTL index).
const revokedAccessTokenSchema = new mongoose.Schema(
  {
    _id: { type: String },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false }
);
revokedAccessTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RevokedAccessToken = mongoose.models.RevokedAccessToken
  || mongoose.model('RevokedAccessToken', revokedAccessTokenSchema);

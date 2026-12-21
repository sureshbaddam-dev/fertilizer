import mongoose from 'mongoose';

// One document per signed-in device (browser, phone). Each device refreshes and signs out on its own.
// Only a hash of the current refresh token's id is kept, never a token itself.
const userSessionSchema = new mongoose.Schema(
  {
    _id: { type: String }, // the session id ("sid" in the tokens); random, not guessable
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    refreshJtiHash: { type: String, required: true },
    // Set when the session was converted from a pre-multi-device refresh token (7-day migration window),
    // so that old token being used again can still be recognised as reuse.
    legacyTokenHash: { type: String, default: null },
    client: { type: String, enum: ['web', 'app'], default: 'web' },
    userAgent: { type: String, default: '' },
    lastUsedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true }, // sliding: 7 days after the last refresh
    absoluteExpiresAt: { type: Date, required: true }, // fixed upper limit from sign-in
    revokedAt: { type: Date, default: null },
    revokeReason: { type: String, default: null },
  },
  { timestamps: true, versionKey: false }
);

// The database removes a session once it can no longer be used (every token it issued has expired by then)
userSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
userSessionSchema.index({ userId: 1, revokedAt: 1, lastUsedAt: -1 });
userSessionSchema.index({ legacyTokenHash: 1 }, { partialFilterExpression: { legacyTokenHash: { $type: 'string' } } });

export const UserSession = mongoose.models.UserSession || mongoose.model('UserSession', userSessionSchema);

// When the multi-device sessions started on this database: old refresh tokens are accepted (and converted)
// for 7 days from then. Kept in the database so every server instance uses the same date.
const authMigrationStateSchema = new mongoose.Schema(
  {
    _id: { type: String },
    startedAt: { type: Date, required: true },
  },
  { versionKey: false }
);

export const AuthMigrationState = mongoose.models.AuthMigrationState
  || mongoose.model('AuthMigrationState', authMigrationStateSchema);

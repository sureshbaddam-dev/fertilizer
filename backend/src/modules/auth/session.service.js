import crypto from 'crypto';
import { UserSession, AuthMigrationState } from './userSession.model.js';
import { User } from './user.model.js';
import { redisService } from '../../services/redis.service.js';
import { logger } from '../../config/logger.config.js';

// Website and mobile sessions, one per signed-in device (see userSession.model.js).
//
// Rules:
// - Signing in starts a new session; other devices are not touched.
// - A refresh exchanges the device's refresh token for a new one in one atomic step.
// - A refresh token that is not the session's current one (a copy, or one already exchanged) is reuse:
//   that session ends, and only that one.
// - Signing out ends the current session; "log out of all devices", a password change and a password
//   reset end all of them.
// - Access tokens carry the session id and stop working as soon as their session ends.
//
// Migration: refresh tokens issued before this design (no session id; one per shop, stored on the user)
// are accepted for 7 days from the first start of this code on the database, and are converted into a
// session on their first refresh. After that they are refused and the shop signs in again once.

const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 7 * DAY_MS; // same as the 7-day refresh token and cookie
export const LEGACY_WINDOW_MS = 7 * DAY_MS;
const MIGRATION_ID = 'multi-device-sessions';

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
export const sessionLimits = () => ({
  maxAgeMs: positive(process.env.SESSION_MAX_DAYS, 90) * DAY_MS,
  maxActive: Math.floor(positive(process.env.MAX_ACTIVE_SESSIONS_PER_USER, 10)),
});

export const hashValue = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const newId = () => crypto.randomUUID();
const idleExpiry = (now) => new Date(now.getTime() + SESSION_IDLE_MS);
const usable = (now) => ({ revokedAt: null, expiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now } });

/** What is stored about the device: the kind of client and its user-agent text (no address, no location). */
export const describeDevice = (req) => ({
  client: req?.headers?.origin || req?.cookies?.refreshToken || req?.cookies?.token ? 'web' : 'app',
  userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 200),
});

let cutoffCache = null;
/** Test helper: forget the cached migration end date. */
export const clearMigrationCache = () => { cutoffCache = null; };

const forgetLegacyToken = async (userId) => {
  await User.updateOne({ _id: userId }, { $set: { currentRefreshToken: null } });
  await redisService.del(`refresh_token:${userId}`).catch(() => {});
};

export const sessionService = {
  /** Starts a session for a newly signed-in device. Returns its id and the id of its first refresh token. */
  async create(userId, device = {}, { legacyTokenHash = null } = {}) {
    const now = new Date();
    const sid = newId();
    const jti = newId();
    const absoluteExpiresAt = new Date(now.getTime() + sessionLimits().maxAgeMs);
    await UserSession.create({
      _id: sid,
      userId,
      refreshJtiHash: hashValue(jti),
      legacyTokenHash,
      client: device.client === 'app' ? 'app' : 'web',
      userAgent: String(device.userAgent || '').slice(0, 200),
      lastUsedAt: now,
      expiresAt: idleExpiry(now),
      absoluteExpiresAt,
    });
    await this.enforceLimit(userId);
    return { sid, jti };
  },

  /** Keeps at most MAX_ACTIVE_SESSIONS_PER_USER (default 10) sessions: the least recently used ones end. */
  async enforceLimit(userId) {
    const now = new Date();
    const extra = await UserSession.find({ userId, ...usable(now) })
      .sort({ lastUsedAt: -1, createdAt: -1 })
      .skip(sessionLimits().maxActive)
      .select('_id')
      .lean();
    if (extra.length) {
      await UserSession.updateMany(
        { _id: { $in: extra.map((s) => s._id) }, revokedAt: null },
        { $set: { revokedAt: now, revokeReason: 'limit' } }
      );
    }
  },

  /**
   * Exchanges refresh token id `jti` of session `sid` for a new one in one atomic step, so of two requests
   * with the same token only one can succeed. If the session is alive but `jti` is not its current token,
   * the token was used before: the session ends (only this device). Returns { ok, jti } or { ok: false, reason }.
   */
  async rotate(sid, userId, jti) {
    const now = new Date();
    const next = newId();
    const updated = await UserSession.findOneAndUpdate(
      { _id: sid, userId, refreshJtiHash: hashValue(jti), ...usable(now) },
      { $set: { refreshJtiHash: hashValue(next), lastUsedAt: now, expiresAt: idleExpiry(now) } },
      { returnDocument: 'after' }
    ).select('_id').lean();
    if (updated) return { ok: true, jti: next };

    const ended = await UserSession.findOneAndUpdate(
      { _id: sid, userId, ...usable(now) },
      { $set: { revokedAt: now, revokeReason: 'reuse' } }
    ).select('_id').lean();
    if (ended) {
      logger.warn(`[sessions] A refresh token was used again; that device's session was ended (user ${userId}).`);
      return { ok: false, reason: 'reuse' };
    }
    return { ok: false, reason: 'ended' };
  },

  /** New tokens for a session that is already signed in (e.g. after onboarding), without a new session. */
  async reissue(sid, userId) {
    const now = new Date();
    const next = newId();
    const updated = await UserSession.findOneAndUpdate(
      { _id: sid, userId, ...usable(now) },
      { $set: { refreshJtiHash: hashValue(next), lastUsedAt: now, expiresAt: idleExpiry(now) } },
      { returnDocument: 'after' }
    ).select('_id').lean();
    return updated ? { sid, jti: next } : null;
  },

  async isActive(sid, userId) {
    if (!sid || !userId) return false;
    return Boolean(await UserSession.exists({ _id: sid, userId, ...usable(new Date()) }));
  },

  async revoke(sid, userId, reason) {
    await UserSession.updateOne({ _id: sid, userId, revokedAt: null }, { $set: { revokedAt: new Date(), revokeReason: reason } });
  },

  /** Ends every session of the user, including one still held as a pre-migration token. */
  async revokeAll(userId, reason) {
    await UserSession.updateMany({ userId, revokedAt: null }, { $set: { revokedAt: new Date(), revokeReason: reason } });
    await forgetLegacyToken(userId);
  },

  // ---- 7-day migration from one refresh token per shop ----

  /** Until when pre-migration refresh and access tokens are accepted. LEGACY_SESSIONS_UNTIL (ISO date) overrides. */
  async legacyCutoff() {
    const override = process.env.LEGACY_SESSIONS_UNTIL;
    if (override) {
      const date = new Date(override);
      if (!Number.isNaN(date.getTime())) return date;
      logger.warn('[sessions] LEGACY_SESSIONS_UNTIL is not a valid date; using the recorded migration start.');
    }
    if (cutoffCache && Date.now() - cutoffCache.readAt < 60 * 1000) return cutoffCache.value;
    let state;
    try {
      state = await AuthMigrationState.findOneAndUpdate(
        { _id: MIGRATION_ID },
        { $setOnInsert: { startedAt: new Date() } },
        { upsert: true, returnDocument: 'after' }
      ).lean();
    } catch (err) {
      if (err?.code !== 11000) throw err; // another server recorded it at the same moment
      state = await AuthMigrationState.findById(MIGRATION_ID).lean();
    }
    const value = new Date(new Date(state.startedAt).getTime() + LEGACY_WINDOW_MS);
    cutoffCache = { value, readAt: Date.now() };
    return value;
  },

  async legacyAccepted() {
    return Date.now() < (await this.legacyCutoff()).getTime();
  },

  /**
   * Converts a pre-migration refresh token into a session. The token is claimed in one atomic step (it must
   * still be the one stored on the user), so it converts only once. Returns { sid, jti } or null.
   */
  async convertLegacy(userId, token, device = {}) {
    const claimed = await User.findOneAndUpdate(
      { _id: userId, currentRefreshToken: token },
      { $set: { currentRefreshToken: null } }
    ).select('_id').lean();
    if (!claimed) return null;
    await redisService.del(`refresh_token:${userId}`).catch(() => {});
    return this.create(userId, device, { legacyTokenHash: hashValue(token) });
  },

  /**
   * A pre-migration token that is not the stored one: it was already exchanged or converted (so someone used
   * it before), or it is a copy. The old rule ended the shop's session in this case; the equivalent now is to
   * forget the stored old token and end every session converted from old tokens. Sessions started by signing
   * in after the change are not affected.
   */
  async rejectLegacyReuse(userId) {
    await forgetLegacyToken(userId);
    const res = await UserSession.updateMany(
      { userId, legacyTokenHash: { $type: 'string' }, revokedAt: null },
      { $set: { revokedAt: new Date(), revokeReason: 'legacy-reuse' } }
    );
    logger.warn(`[sessions] An old refresh token was used again; ${res.modifiedCount || 0} converted session(s) ended (user ${userId}).`);
  },

  /** Signing out with a pre-migration token: forget it if it is still the stored one. */
  async signOutLegacy(userId, token) {
    const res = await User.updateOne({ _id: userId, currentRefreshToken: token }, { $set: { currentRefreshToken: null } });
    if (res.modifiedCount) await redisService.del(`refresh_token:${userId}`).catch(() => {});
  },

  forgetLegacyToken,
};

import crypto from 'crypto';
import { redisService } from '../../services/redis.service.js';
import { verifyAccessToken } from '../../utils/jwt.utils.js';
import { RevokedAccessToken } from './revokedAccessToken.model.js';

// Access tokens are signed and live until they expire. Logging out marks the
// token as revoked until its own expiry time, so a copied token stops working.
// Only the hash of the token is stored.
//
// Redis answers quickly for revoked tokens; MongoDB is the record every server shares.
// So a logout is never forgotten when Redis is down, restarts, or comes back with an
// empty per-server fallback.
const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const revokedKey = (hash) => `revoked_access:${hash}`;

export const revokeAccessToken = async (token) => {
  if (!token || typeof token !== 'string') return false;
  let decoded;
  try {
    // Only genuine tokens are stored, so nobody can fill the store with junk keys.
    decoded = verifyAccessToken(token);
  } catch {
    return false;
  }
  const secondsLeft = Math.ceil(Number(decoded?.exp) - Date.now() / 1000);
  if (!Number.isFinite(secondsLeft) || secondsLeft <= 0) return false;
  const hash = tokenHash(token);
  await RevokedAccessToken.updateOne(
    { _id: hash },
    { $setOnInsert: { expiresAt: new Date(Number(decoded.exp) * 1000) } },
    { upsert: true }
  );
  await redisService.set(revokedKey(hash), 1, secondsLeft);
  return true;
};

export const isAccessTokenRevoked = async (token) => {
  if (!token || typeof token !== 'string') return false;
  const hash = tokenHash(token);
  if (await redisService.get(revokedKey(hash))) return true;
  return Boolean(await RevokedAccessToken.exists({ _id: hash, expiresAt: { $gt: new Date() } }));
};

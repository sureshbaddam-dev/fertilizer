import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';

/**
 * Admin tokens
 *  - access:  short-lived, sent by the admin panel in the Authorization header only
 *  - refresh: longer-lived, only in an httpOnly cookie scoped to /admin/auth, replaced on every use
 * Both carry the admin's session version; raising it (logout, reuse of an old refresh token)
 * ends every session of that admin at once.
 */
export const ADMIN_ACCESS_TTL = '30m';
export const ADMIN_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const VALID_ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin', 'support_admin'];

export const adminSecret = () => {
  const secret = process.env.ADMIN_JWT_SECRET;
  if (!secret) {
    logger.error('[ADMIN AUTH ERROR] Server misconfiguration: ADMIN_JWT_SECRET environment variable is missing.');
    throw new AppError('Internal server configuration error: admin secret missing.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
  }
  return secret;
};

export const issueAdminTokens = (user, username) => {
  const sv = Number(user.adminSessionVersion || 0);
  const role = String(user.role || '').toLowerCase().trim();
  const jti = crypto.randomUUID();
  const base = { id: user._id.toString(), role, isAdminToken: true, username, sv };
  return {
    jti,
    accessToken: jwt.sign({ ...base, typ: 'admin_access' }, adminSecret(), { expiresIn: ADMIN_ACCESS_TTL }),
    refreshToken: jwt.sign({ ...base, typ: 'admin_refresh', jti }, adminSecret(), { expiresIn: Math.floor(ADMIN_REFRESH_TTL_MS / 1000) }),
  };
};

/** Verifies a token of the given type; returns its claims or null. */
export const readAdminToken = (token, typ, { allowExpired = false } = {}) => {
  if (!token || typeof token !== 'string') return null;
  try {
    const claims = jwt.verify(token, adminSecret(), { ignoreExpiration: allowExpired });
    return claims?.isAdminToken && claims.typ === typ ? claims : null;
  } catch (err) {
    if (err instanceof AppError) throw err;
    return null;
  }
};

export const hashJti = (jti) => crypto.createHash('sha256').update(String(jti)).digest('hex');

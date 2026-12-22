import crypto from 'crypto';
import { issueAdminTokens, readAdminToken, hashJti, VALID_ADMIN_ROLES } from '../utils/adminTokens.js';
import bcrypt from 'bcryptjs';
import { User } from '../../auth/user.model.js';
import { sessionService } from '../../auth/session.service.js';
import { logger } from '../../../config/logger.config.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

// Same rule as shop passwords (upper, lower, number, special character), but at least 12 characters for admins.
// bcrypt ignores everything after 72 bytes, so longer passwords are refused rather than silently cut.
export const ADMIN_PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,}$/;
export const ADMIN_PASSWORD_MAX_BYTES = 72;
const ADMIN_PASSWORD_RULE_MESSAGE =
  'New password must have at least 12 characters, including an uppercase letter, a lowercase letter, a number and a special character.';

const CONFIGURED_ADMIN_PASSWORD_FIELDS = '+adminPasswordHash +adminEnvHashFingerprint';

const fingerprint = (value) => crypto.createHash('sha256').update(String(value || '')).digest('hex');

const passwordMatches = async (password, hash) => {
  if (!password || typeof password !== 'string' || !hash || typeof hash !== 'string') return false;
  try {
    return await bcrypt.compare(password, hash);
  } catch (err) {
    logger.error({ err: err.message }, '[ADMIN AUTH] Error during bcrypt password verification');
    return false;
  }
};

export const isConfiguredUsername = (name) => {
  const expected = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  return Boolean(expected) && typeof name === 'string' && name.trim().toLowerCase() === expected;
};

/** The configured super admin is the account with the configured phone number, else the super admin role. */
export const findConfiguredAdmin = async (fields = '') => {
  const envAdminPhone = (process.env.ADMIN_PHONE_NUMBER || '').trim();
  const last10 = envAdminPhone.replace(/\D/g, '').slice(-10);
  const adminQuery = {
    $or: [
      ...(last10 ? [{ mobile: envAdminPhone }, { mobile: `+91${last10}` }, { mobile: last10 }] : []),
      { role: { $in: ['super_admin', 'SUPER_ADMIN'] } },
    ],
  };
  try {
    return await User.findOne(adminQuery).select(fields);
  } catch (dbErr) {
    logger.error({ err: dbErr.message }, '[ADMIN AUTH] DB query error while looking up admin user');
    throw new AppError('Database error during admin authentication.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
  }
};

/**
 * Password check for the configured admin. Returns 'stored', 'env', 'recovery' or null (wrong password).
 *  - Changed in the panel: only that password works; ADMIN_PASSWORD_HASH no longer does ...
 *  - ... unless the operator has since set a different ADMIN_PASSWORD_HASH ('recovery').
 *  - Never changed in the panel: ADMIN_PASSWORD_HASH is the password (first start).
 */
const checkConfiguredAdminPassword = async (adminUser, password) => {
  const envHash = process.env.ADMIN_PASSWORD_HASH;
  if (adminUser?.adminPasswordHash) {
    if (await passwordMatches(password, adminUser.adminPasswordHash)) return 'stored';
    const envHashReplaced = Boolean(adminUser.adminEnvHashFingerprint) && adminUser.adminEnvHashFingerprint !== fingerprint(envHash);
    if (envHashReplaced && await passwordMatches(password, envHash)) return 'recovery';
    return null;
  }
  return (await passwordMatches(password, envHash)) ? 'env' : null;
};

export const adminAuthService = {
  /**
   * Secure Admin Login using fixed Username and Password (Bcrypt verified)
   * @param {Object} credentials - { username, password }
   */
  async loginAdmin({ username, password } = {}) {
    if (!process.env.ADMIN_JWT_SECRET) {
      logger.error('[ADMIN AUTH ERROR] Server misconfiguration: ADMIN_JWT_SECRET environment variable is missing.');
      throw new AppError('Internal server configuration error: admin secret missing.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
    }

    const expectedPasswordHash = process.env.ADMIN_PASSWORD_HASH;
    if (!expectedPasswordHash) {
      logger.error('[ADMIN AUTH ERROR] Server misconfiguration: ADMIN_PASSWORD_HASH environment variable is missing.');
      throw new AppError('Internal server configuration error: admin password hash missing.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
    }

    const expectedUsername = (process.env.ADMIN_USERNAME || '').trim();
    const rawUsername = typeof username === 'string' ? username.trim() : '';
    const rawPassword = typeof password === 'string' ? password : '';

    if (!rawUsername || !rawPassword) {
      throw new AppError('Invalid username or password', HTTP_STATUS.UNAUTHORIZED);
    }

    let adminUser = null;
    let resolvedUsername = rawUsername;

    // 1. Primary Super Admin flow (configured ADMIN_USERNAME; password set in the panel, else ADMIN_PASSWORD_HASH)
    let configuredMatch = null;
    if (isConfiguredUsername(rawUsername)) {
      adminUser = await findConfiguredAdmin(CONFIGURED_ADMIN_PASSWORD_FIELDS);
      configuredMatch = adminUser ? await checkConfiguredAdminPassword(adminUser, rawPassword) : null;

      if (!configuredMatch) {
        if (!adminUser && await passwordMatches(rawPassword, expectedPasswordHash)) {
          logger.error('[ADMIN AUTH] Super Admin account not found in database. Database must be seeded.');
          throw new AppError('Admin user account not provisioned in database.', HTTP_STATUS.UNAUTHORIZED);
        }
        logger.warn({ username: rawUsername }, '[ADMIN AUTH] Failed admin login attempt.');
        throw new AppError('Invalid username or password', HTTP_STATUS.UNAUTHORIZED);
      }
      resolvedUsername = expectedUsername;
    } else {
      // 2. Database-provisioned Admin flow (super_admin, admin, finance_admin, support_admin by email or mobile)
      const cleanedDigits = rawUsername.replace(/\D/g, '');
      const mobileCandidates = [rawUsername];
      if (cleanedDigits.length === 10) {
        mobileCandidates.push(`+91${cleanedDigits}`, `91${cleanedDigits}`, cleanedDigits);
      } else if (cleanedDigits.length === 12 && cleanedDigits.startsWith('91')) {
        const tenDigit = cleanedDigits.slice(2);
        mobileCandidates.push(`+91${tenDigit}`, tenDigit, cleanedDigits);
      }

      const dbAdminQuery = {
        role: {
          $in: [
            'super_admin',
            'admin',
            'finance_admin',
            'support_admin',
            'SUPER_ADMIN',
            'ADMIN',
            'FINANCE_ADMIN',
            'SUPPORT_ADMIN',
          ],
        },
        $or: [
          { email: rawUsername.toLowerCase() },
          { mobile: { $in: Array.from(new Set(mobileCandidates)) } },
        ],
      };

      try {
        adminUser = await User.findOne(dbAdminQuery).select('+passwordHash');
      } catch (dbErr) {
        logger.error({ err: dbErr.message }, '[ADMIN AUTH] DB query error while looking up admin user');
        throw new AppError('Database error during admin authentication.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
      }

      const isDbPasswordMatch = adminUser ? await adminUser.comparePassword(rawPassword) : false;
      if (!adminUser || !isDbPasswordMatch) {
        logger.warn({ username: rawUsername }, '[ADMIN AUTH] Failed admin login attempt.');
        throw new AppError('Invalid username or password', HTTP_STATUS.UNAUTHORIZED);
      }
      resolvedUsername = adminUser.email || adminUser.mobile || rawUsername;
    }

    if (adminUser.isActive === false) {
      logger.warn({ adminId: adminUser._id }, '[ADMIN AUTH] Deactivated admin attempted login');
      throw new AppError('Admin account has been deactivated.', HTTP_STATUS.FORBIDDEN);
    }

    const normalizedRole = typeof adminUser.role === 'string' ? adminUser.role.toLowerCase().trim() : '';
    if (!VALID_ADMIN_ROLES.includes(normalizedRole)) {
      throw new AppError('Forbidden. Access restricted to Admin Panel users.', HTTP_STATUS.FORBIDDEN);
    }

    // Recovery with a new ADMIN_PASSWORD_HASH: the password set in the panel is dropped (ADMIN_PASSWORD_HASH is the
    // password again until it is changed in the panel) and every earlier admin session ends.
    if (configuredMatch === 'recovery') {
      adminUser = await User.findOneAndUpdate(
        { _id: adminUser._id },
        {
          $inc: { adminSessionVersion: 1 },
          $set: { adminPasswordHash: null, adminEnvHashFingerprint: null, adminPasswordChangedAt: null, adminRefreshJtiHash: null },
        },
        { returnDocument: 'after' }
      );
      if (!adminUser) throw new AppError('Invalid username or password', HTTP_STATUS.UNAUTHORIZED);
      logger.warn({ adminId: adminUser._id }, '[ADMIN AUTH] Admin signed in with a new ADMIN_PASSWORD_HASH (recovery); earlier admin sessions ended');
    }

    const adminUserId = adminUser._id.toString();
    const adminUserObj = {
      _id: adminUser._id,
      ownerName: adminUser.ownerName || 'Admin',
      username: resolvedUsername,
      mobile: adminUser.mobile,
      email: adminUser.email,
      role: normalizedRole,
      isActive: true,
    };

    const { accessToken, refreshToken, jti } = issueAdminTokens(adminUser, resolvedUsername);
    await User.updateOne({ _id: adminUser._id }, { $set: { adminRefreshJtiHash: hashJti(jti) } });

    logger.info({ adminId: adminUserId, username: resolvedUsername, role: adminUserObj.role }, '[ADMIN AUTH] Admin login successful.');

    return {
      user: adminUserObj,
      accessToken,
      refreshToken,
    };
  },

  /**
   * Refresh Admin token using existing refresh token or access token cookie
   */
  async refreshAdminToken(req) {
    const token = req.cookies?.adminRefreshToken;
    if (!token) {
      throw new AppError('No active Admin session token provided', HTTP_STATUS.UNAUTHORIZED);
    }
    const claims = readAdminToken(token, 'admin_refresh');
    if (!claims) {
      throw new AppError('Unauthorized. Invalid or expired Admin session.', HTTP_STATUS.UNAUTHORIZED);
    }

    let user;
    try {
      user = await User.findById(claims.id).select('+adminRefreshJtiHash');
    } catch (dbErr) {
      logger.error({ err: dbErr.message }, '[ADMIN AUTH] DB query error in refreshAdminToken');
      throw new AppError('Database error during admin token refresh.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
    }
    if (!user) {
      throw new AppError('Unauthorized. Admin user account not found in database.', HTTP_STATUS.UNAUTHORIZED);
    }
    if (user.isActive === false) {
      throw new AppError('Forbidden. Admin account has been deactivated.', HTTP_STATUS.FORBIDDEN);
    }
    const dbRole = typeof user.role === 'string' ? user.role.toLowerCase().trim() : '';
    if (!VALID_ADMIN_ROLES.includes(dbRole)) {
      throw new AppError('Forbidden. Access restricted to Admin Panel users.', HTTP_STATUS.FORBIDDEN);
    }
    if (Number(claims.sv) !== Number(user.adminSessionVersion || 0)) {
      throw new AppError('Unauthorized. Admin session has ended. Please log in again.', HTTP_STATUS.UNAUTHORIZED);
    }

    // Each refresh token works once. Seeing an old one again means it was copied: end every session.
    const rotated = await User.findOneAndUpdate(
      { _id: user._id, adminRefreshJtiHash: hashJti(claims.jti), adminSessionVersion: user.adminSessionVersion || 0 },
      { $set: { adminRefreshJtiHash: '__rotating__' } },
      { returnDocument: 'after' }
    );
    if (!rotated) {
      await User.updateOne({ _id: user._id }, { $inc: { adminSessionVersion: 1 }, $set: { adminRefreshJtiHash: null } });
      logger.warn({ adminId: user._id }, '[ADMIN AUTH] Reused admin refresh token: all admin sessions ended');
      throw new AppError('Unauthorized. Admin session has ended. Please log in again.', HTTP_STATUS.UNAUTHORIZED);
    }
    const resolvedUsername = claims.username || user.email || user.mobile;
    const { accessToken, refreshToken, jti } = issueAdminTokens(rotated, resolvedUsername);
    await User.updateOne({ _id: user._id }, { $set: { adminRefreshJtiHash: hashJti(jti) } });

    return {
      user: {
        _id: user._id.toString(),
        ownerName: user.ownerName || 'Admin',
        username: resolvedUsername,
        mobile: user.mobile,
        email: user.email || '',
        role: dbRole,
      },
      accessToken,
      refreshToken,
    };
  },

  /** Ends every session of the admin who sends this request (refresh cookie or access token). */
  async logoutAdmin(req) {
    const bearer = req.headers?.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null;
    const claims = readAdminToken(req.cookies?.adminRefreshToken, 'admin_refresh', { allowExpired: true })
      || readAdminToken(bearer, 'admin_access', { allowExpired: true });
    if (claims?.id) {
      await User.updateOne({ _id: claims.id }, { $inc: { adminSessionVersion: 1 }, $set: { adminRefreshJtiHash: null } });
    }
  },

  /**
   * Signed-in admin changes their own password. The current password must be correct (checked the same way as
   * at sign-in). Afterwards every session of this admin ends, this one included, so they sign in again.
   *  - Signed in as the configured admin (ADMIN_USERNAME): the new password is stored for the Admin Panel only;
   *    ADMIN_PASSWORD_HASH stops working until the operator sets a different one (recovery).
   *  - Database admins: their account password is replaced, and their other sessions end too.
   * A wrong current password is a 400, not a 401, so it does not sign the admin out.
   */
  async changeAdminPassword(adminUser, sessionUsername, { currentPassword, newPassword, confirmPassword } = {}) {
    if (!currentPassword || typeof currentPassword !== 'string') {
      throw new AppError('Please enter your current password.', HTTP_STATUS.BAD_REQUEST);
    }
    if (!newPassword || typeof newPassword !== 'string' || !ADMIN_PASSWORD_RULE.test(newPassword)) {
      throw new AppError(ADMIN_PASSWORD_RULE_MESSAGE, HTTP_STATUS.BAD_REQUEST);
    }
    if (Buffer.byteLength(newPassword, 'utf8') > ADMIN_PASSWORD_MAX_BYTES) {
      throw new AppError('New password is too long (at most 72 characters).', HTTP_STATUS.BAD_REQUEST);
    }
    if (confirmPassword !== newPassword) {
      throw new AppError('New password and confirmation do not match.', HTTP_STATUS.BAD_REQUEST);
    }
    if (newPassword === currentPassword) {
      throw new AppError('New password must be different from the current password.', HTTP_STATUS.BAD_REQUEST);
    }
    if (!adminUser?._id) {
      throw new AppError('Unauthorized access. Admin authentication required.', HTTP_STATUS.UNAUTHORIZED);
    }

    const configuredAdmin = isConfiguredUsername(sessionUsername) ? await findConfiguredAdmin(CONFIGURED_ADMIN_PASSWORD_FIELDS) : null;
    const isConfiguredSession = Boolean(configuredAdmin) && configuredAdmin._id.equals(adminUser._id);
    const salt = await bcrypt.genSalt(10);

    if (isConfiguredSession) {
      if (!(await checkConfiguredAdminPassword(configuredAdmin, currentPassword))) {
        logger.warn({ adminId: adminUser._id }, '[ADMIN AUTH] Admin password change refused: wrong current password');
        throw new AppError('Current password is incorrect.', HTTP_STATUS.BAD_REQUEST);
      }
      await User.updateOne(
        { _id: adminUser._id },
        {
          $inc: { adminSessionVersion: 1 },
          $set: {
            adminPasswordHash: await bcrypt.hash(newPassword, salt),
            adminEnvHashFingerprint: fingerprint(process.env.ADMIN_PASSWORD_HASH),
            adminPasswordChangedAt: new Date(),
            adminRefreshJtiHash: null,
          },
        }
      );
    } else {
      const user = await User.findById(adminUser._id).select('+passwordHash');
      if (!user) {
        throw new AppError('Unauthorized. Admin user account not found in database.', HTTP_STATUS.UNAUTHORIZED);
      }
      if (!(await user.comparePassword(currentPassword))) {
        logger.warn({ adminId: adminUser._id }, '[ADMIN AUTH] Admin password change refused: wrong current password');
        throw new AppError('Current password is incorrect.', HTTP_STATUS.BAD_REQUEST);
      }
      await User.updateOne(
        { _id: adminUser._id },
        {
          $inc: { adminSessionVersion: 1 },
          $set: {
            passwordHash: await bcrypt.hash(newPassword, salt),
            passwordChangedAt: new Date(Date.now() - 1000),
            adminPasswordChangedAt: new Date(),
            adminRefreshJtiHash: null,
          },
        }
      );
      // The same account password also signs in to the shop app: end those sessions as well
      await sessionService.revokeAll(adminUser._id, 'password');
    }

    logger.info({ adminId: adminUser._id }, '[ADMIN AUTH] Admin password changed; all admin sessions ended');
    return { message: 'Password changed. Please sign in again with your new password.' };
  },
};

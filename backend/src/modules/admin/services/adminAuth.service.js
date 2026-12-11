import { issueAdminTokens, readAdminToken, hashJti, VALID_ADMIN_ROLES } from '../utils/adminTokens.js';
import bcrypt from 'bcryptjs';
import { User } from '../../auth/user.model.js';
import { logger } from '../../../config/logger.config.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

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

    // 1. Primary Super Admin flow (matches configured ADMIN_USERNAME + ADMIN_PASSWORD_HASH)
    if (expectedUsername && rawUsername.toLowerCase() === expectedUsername.toLowerCase()) {
      let isPasswordMatch = false;
      try {
        isPasswordMatch = await bcrypt.compare(rawPassword, expectedPasswordHash);
      } catch (err) {
        logger.error({ err: err.message }, '[ADMIN AUTH] Error during bcrypt password verification');
        isPasswordMatch = false;
      }

      if (!isPasswordMatch) {
        logger.warn({ username: rawUsername }, '[ADMIN AUTH] Failed admin login attempt.');
        throw new AppError('Invalid username or password', HTTP_STATUS.UNAUTHORIZED);
      }

      // The configured super admin is the account with the configured phone number, else the super admin role
      const envAdminPhone = (process.env.ADMIN_PHONE_NUMBER || '').trim();
      const last10 = envAdminPhone.replace(/\D/g, '').slice(-10);
      const adminQuery = {
        $or: [
          ...(last10 ? [{ mobile: envAdminPhone }, { mobile: `+91${last10}` }, { mobile: last10 }] : []),
          { role: { $in: ['super_admin', 'SUPER_ADMIN'] } },
        ],
      };

      try {
        adminUser = await User.findOne(adminQuery);
      } catch (dbErr) {
        logger.error({ err: dbErr.message }, '[ADMIN AUTH] DB query error while looking up admin user');
        throw new AppError('Database error during admin authentication.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
      }

      if (!adminUser) {
        logger.error('[ADMIN AUTH] Super Admin account not found in database. Database must be seeded.');
        throw new AppError('Admin user account not provisioned in database.', HTTP_STATUS.UNAUTHORIZED);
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
};

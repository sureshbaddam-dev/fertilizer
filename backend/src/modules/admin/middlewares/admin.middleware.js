import { readAdminToken } from '../utils/adminTokens.js';
import { sendError } from '../../../common/apiResponse.js';
import { User } from '../../auth/user.model.js';
import { logger } from '../../../config/logger.config.js';
import mongoose from 'mongoose';

/**
 * Strict Admin Authorization Middleware
 * - Verifies token signature strictly against ADMIN_JWT_SECRET
 * - Rejects non-admin tokens, merchant tokens, and forged tokens
 * - Fails closed (500) if ADMIN_JWT_SECRET is unconfigured
 * - Validates ObjectId format before querying database
 * - Looks up user directly in MongoDB; strictly rejects non-existent or inactive admins
 * - Halts with 500 on database query errors (never falls back)
 * - Authorizes against normalized database roles using strict exact matching
 */
export const requireAdminRole = (
  allowedRoles = ['admin', 'super_admin', 'finance_admin', 'support_admin']
) => {
  return async (req, res, next) => {
    try {
      // 1. Admin access token from the Authorization header only. Cookies are never accepted here, so a
      //    page on another site cannot make the browser perform admin actions (no CSRF on admin routes).
      const token = req.headers?.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null;

      if (!token) {
        return sendError(res, 'Unauthorized access. Admin authentication required.', 401);
      }

      // 2. Verify token strictly using ADMIN_JWT_SECRET; fail-closed if missing
      const adminSecret = process.env.ADMIN_JWT_SECRET;
      if (!adminSecret) {
        logger.error('[ADMIN AUTH ERROR] Server misconfiguration: ADMIN_JWT_SECRET environment variable is missing.');
        return sendError(res, 'Internal server configuration error: admin secret missing.', 500);
      }

      // Only access tokens: a refresh token is never accepted for admin actions
      const decoded = readAdminToken(token, 'admin_access');
      if (!decoded) {
        return sendError(res, 'Unauthorized. Invalid or expired Admin token.', 401);
      }

      // 3. Validate user identity and look up against MongoDB
      const userId = decoded.id || decoded._id || decoded.sub;
      if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
        return sendError(res, 'Unauthorized. Invalid user identity in token.', 401);
      }

      let user;
      try {
        user = await User.findById(userId).select('-passwordHash');
      } catch (dbErr) {
        logger.error({ err: dbErr.message }, '[ADMIN AUTH ERROR] Database error during admin lookup');
        return sendError(res, 'Internal server error during authorization.', 500);
      }

      if (!user) {
        return sendError(res, 'Unauthorized. Admin user account not found in database.', 401);
      }

      if (user.isActive === false) {
        return sendError(res, 'Forbidden. Admin user account has been deactivated.', 403);
      }

      // Logged out, or sessions ended after a reused refresh token
      if (Number(decoded.sv) !== Number(user.adminSessionVersion || 0)) {
        return sendError(res, 'Unauthorized. Admin session has ended. Please log in again.', 401);
      }

      // 4. Role Authorization based strictly on authoritative MongoDB user role
      if (!user.role || typeof user.role !== 'string') {
        return sendError(res, 'Forbidden. Missing or invalid admin role.', 403);
      }

      const dbRole = user.role.toLowerCase().trim();
      const VALID_ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin', 'support_admin'];
      const isAdminUser = VALID_ADMIN_ROLES.includes(dbRole);

      if (!isAdminUser) {
        return sendError(res, 'Forbidden. Access restricted to Admin Panel users.', 403);
      }

      if (allowedRoles && allowedRoles.length > 0) {
        const normalizedAllowed = allowedRoles.map((r) => String(r).toLowerCase().trim());
        const hasRole = normalizedAllowed.includes(dbRole);
        if (!hasRole) {
          logger.warn(
            { dbRole, allowedRoles },
            '[ADMIN AUTH WARNING] Forbidden admin access attempt with insufficient privileges.'
          );
          return sendError(res, 'Forbidden. Insufficient admin privileges for this action.', 403);
        }
      }

      req.user = user;
      req.adminUser = user;
      // How this session signed in (configured admin username, or the admin's e-mail / mobile)
      req.adminSessionUsername = typeof decoded.username === 'string' ? decoded.username : '';
      next();
    } catch (error) {
      logger.error({ error: error.message }, 'Admin middleware authorization failed');
      return sendError(res, 'Internal server error during authorization.', 500);
    }
  };
};

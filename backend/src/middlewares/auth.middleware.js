import { asyncHandler } from '../utils/asyncHandler.js';
import { AppError } from '../utils/appError.js';
import { HTTP_STATUS } from '../common/httpStatuses.js';
import { verifyAccessToken } from '../utils/jwt.utils.js';
import { User } from '../modules/auth/user.model.js';
import { logger } from '../config/logger.config.js';
import { isAccessTokenRevoked } from '../modules/auth/accessRevocation.js';

export const protect = asyncHandler(async (req, _res, next) => {
  let token;
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  } else if (req.cookies && (req.cookies.token || req.cookies.jwt)) {
    token = req.cookies.token || req.cookies.jwt;
  }

  if (!token) {
    return next(new AppError('Authentication token missing. Please log in.', HTTP_STATUS.UNAUTHORIZED));
  }

  try {
    const decoded = verifyAccessToken(token);

    // A token that was logged out is refused even before it expires.
    if (await isAccessTokenRevoked(token)) {
      return next(new AppError('This session has been logged out. Please log in again.', HTTP_STATUS.UNAUTHORIZED));
    }

    // Optimization: Reuse existing req.user if already populated for this token subject
    if (req.user && req.user._id && req.user._id.toString() === decoded.id) {
      return next();
    }

    // Optimization: Retrieve only required fields with .lean() for fast read-only query
    let userQuery = User.findById(decoded.id);
    if (userQuery && typeof userQuery.select === 'function') {
      userQuery = userQuery.select('_id ownerName mobile email role isActive passwordChangedAt isMobileVerified emailVerified isProfileComplete profilePicUrl termsAccepted');
    }
    if (userQuery && typeof userQuery.lean === 'function') {
      userQuery = userQuery.lean();
    }
    const user = await userQuery;

    logger.info(`[Protect Middleware] Decoded payload user id: ${decoded?.id}, Found MongoDB user: ${user ? user._id : 'NONE'}, isActive: ${user ? user.isActive : false}`);

    if (!user || !user.isActive) {
      return next(new AppError('User belonging to this token no longer exists or is inactive.', HTTP_STATUS.UNAUTHORIZED));
    }

    // Invalidate access tokens issued prior to password reset
    if (user.passwordChangedAt) {
      const changedTimestamp = Math.floor(new Date(user.passwordChangedAt).getTime() / 1000);
      if (decoded.iat && decoded.iat < changedTimestamp) {
        return next(new AppError('Password was recently changed. Please log in again.', HTTP_STATUS.UNAUTHORIZED));
      }
    }

    req.user = user;
    next();
  } catch (_error) {
    return next(new AppError('Invalid or expired authentication token. Please log in again.', HTTP_STATUS.UNAUTHORIZED));
  }
});

export const authenticate = protect;

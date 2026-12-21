import crypto from 'crypto';
import { envConfig } from '../config/env.config.js';
import { HTTP_STATUS } from '../common/httpStatuses.js';
import { verifySignedCsrfToken } from '../utils/csrf.utils.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Public routes that do not require double-submit CSRF token validation when unauthenticated.
// NOTE: Even for these paths, Origin / Referer validation is strictly enforced on mutating requests
// from browsers to prevent Login CSRF and Cross-Site registration abuse!
const PUBLIC_MUTATING_PATHS = [
  `${envConfig.apiPrefix}/auth/login`,
  `${envConfig.apiPrefix}/auth/signup`,
  `${envConfig.apiPrefix}/auth/signup/initiate-otp`,
  `${envConfig.apiPrefix}/auth/signup/verify-otp`,
  `${envConfig.apiPrefix}/auth/signup/resend-otp`,
  `${envConfig.apiPrefix}/auth/signup/email`,
  `${envConfig.apiPrefix}/auth/verify-signup-otp`,
  `${envConfig.apiPrefix}/auth/verify-email`,
  `${envConfig.apiPrefix}/auth/resend-verification`,
  `${envConfig.apiPrefix}/auth/forgot-password`,
  `${envConfig.apiPrefix}/auth/verify-forgot-otp`,
  `${envConfig.apiPrefix}/auth/reset-password`,
  `${envConfig.apiPrefix}/auth/google`,
  `${envConfig.apiPrefix}/admin/auth/login`,
  `${envConfig.apiPrefix}/analytics/ping`,
];

/**
 * Validates whether an origin matches allowed CORS origins or local development addresses.
 */
const isOriginAllowed = (origin) => {
  if (!origin || typeof origin !== 'string') return false;
  if (origin === 'null') return false;

  const isDev = envConfig.env === 'development';
  const isDevLocal = /^http:\/\/(localhost|127\.0\.0\.1|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/i.test(origin);
  const isAllowed = envConfig.cors?.allowedOrigins?.includes(origin);

  return isAllowed || (isDev && isDevLocal);
};

export const csrfProtection = (req, res, next) => {
  // 1. Safe HTTP methods (GET, HEAD, OPTIONS) do not modify server state
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  // 2. Identify client authentication channel
  const hasAuthCookie = Boolean(req.cookies && (req.cookies.token || req.cookies.refreshToken));
  const authHeader = req.headers.authorization;
  const isBearerClient = Boolean(
    authHeader &&
    authHeader.startsWith('Bearer ') &&
    authHeader.split(' ')[1]?.trim().length >= 20
  );

  // 3. Genuine Bearer-authenticated clients (Flutter Mobile, Admin Panel)
  // Only clients WITHOUT ambient browser session cookies qualify for the Bearer exemption.
  // A browser request with session cookies CANNOT bypass CSRF by attaching an arbitrary Bearer header.
  if (isBearerClient && !hasAuthCookie) {
    return next();
  }

  const cleanPath = (req.originalUrl ? req.originalUrl.split('?')[0] : req.path).replace(/\/+$/, '');

  // 4. Server-to-server webhook exemption (e.g. Razorpay webhook verified by its own HMAC middleware)
  if (cleanPath === `${envConfig.apiPrefix}/subscriptions/webhook`) {
    return next();
  }

  // 5. Origin / Referer Validation
  // Extract origin from 'Origin' header or fallback to parsed 'Referer' header
  let requestOrigin = req.headers.origin;
  if (!requestOrigin && req.headers.referer) {
    try {
      requestOrigin = new URL(req.headers.referer).origin;
    } catch (_err) {
      return res.status(HTTP_STATUS.FORBIDDEN).json({
        success: false,
        message: 'Cross-Site Request Forgery (CSRF) validation failed: malformed Referer header.',
        statusCode: HTTP_STATUS.FORBIDDEN,
      });
    }
  }

  // If Origin/Referer is present, verify against allowed origins
  if (requestOrigin) {
    if (!isOriginAllowed(requestOrigin)) {
      return res.status(HTTP_STATUS.FORBIDDEN).json({
        success: false,
        message: 'Cross-Site Request Forgery (CSRF) validation failed: untrusted origin.',
        statusCode: HTTP_STATUS.FORBIDDEN,
      });
    }
  } else {
    // If request has browser auth cookies, omitting both Origin and Referer on a mutating request is forbidden
    if (hasAuthCookie) {
      return res.status(HTTP_STATUS.FORBIDDEN).json({
        success: false,
        message: 'Cross-Site Request Forgery (CSRF) validation failed: missing origin and referer on authenticated request.',
        statusCode: HTTP_STATUS.FORBIDDEN,
      });
    }
  }

  // 6. Public mutating endpoints (login, signup, password reset):
  // When unauthenticated (no cookies), allow if origin check passed or was a non-browser client without cookies.
  // This explicitly prevents Login CSRF (since cross-origin browser requests carry their origin and get rejected in step 5).
  const isPublicPath = PUBLIC_MUTATING_PATHS.some((p) => cleanPath === p || cleanPath.startsWith(`${p}/`));
  if (isPublicPath && !hasAuthCookie) {
    return next();
  }

  // 7. Double-Submit CSRF Token Validation for Cookie-Authenticated Requests
  const clientCsrfToken = req.headers['x-xsrf-token'] || req.headers['x-csrf-token'];
  const cookieCsrfToken = req.cookies?.['XSRF-TOKEN'];

  if (!clientCsrfToken || !cookieCsrfToken) {
    return res.status(HTTP_STATUS.FORBIDDEN).json({
      success: false,
      message: 'CSRF token missing. Please refresh and try again.',
      statusCode: HTTP_STATUS.FORBIDDEN,
    });
  }

  // A. Timing-safe comparison to prevent timing attacks
  const clientBuffer = Buffer.from(String(clientCsrfToken));
  const cookieBuffer = Buffer.from(String(cookieCsrfToken));

  if (clientBuffer.length !== cookieBuffer.length || !crypto.timingSafeEqual(clientBuffer, cookieBuffer)) {
    return res.status(HTTP_STATUS.FORBIDDEN).json({
      success: false,
      message: 'CSRF token invalid. Please refresh and try again.',
      statusCode: HTTP_STATUS.FORBIDDEN,
    });
  }

  // B. Cryptographic signature check: prevents attacker-controlled cookie injection
  // Even if an attacker injects an arbitrary cookie via an insecure subdomain or MITM,
  // it is rejected because the attacker lacks the server secret to generate a valid HMAC signature.
  if (!verifySignedCsrfToken(cookieCsrfToken)) {
    return res.status(HTTP_STATUS.FORBIDDEN).json({
      success: false,
      message: 'CSRF token signature invalid. Untrusted or injected cookie rejected.',
      statusCode: HTTP_STATUS.FORBIDDEN,
    });
  }

  next();
};

import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../common/apiResponse.js';
import { HTTP_STATUS } from '../../common/httpStatuses.js';
import { authService } from './auth.service.js';
import { envConfig } from '../../config/env.config.js';
import { logger } from '../../config/logger.config.js';
import { generateSignedCsrfToken, verifySignedCsrfToken } from '../../utils/csrf.utils.js';
import { revokeAccessToken } from './accessRevocation.js';
import { describeDevice } from './session.service.js';
import { maskEmail } from '../../utils/logMask.utils.js';

export const signup = asyncHandler(async (req, res) => {
  logger.info(`[4] Service Started`);
  const result = await authService.signup(req.body);
  logger.info(`[8] Response Sent`);
  return sendSuccess(res, 'Registration initiated. OTP sent to mobile number.', result, HTTP_STATUS.OK);
});

const isProduction = process.env.NODE_ENV === 'production';
const cookieDomain = process.env.COOKIE_DOMAIN || envConfig.cookie?.domain || undefined;
const sameSitePolicy = isProduction ? (cookieDomain ? 'lax' : 'none') : 'lax';
const isSecure = isProduction;

export const getAccessCookieOptions = () => ({
  httpOnly: true,
  secure: isSecure,
  sameSite: sameSitePolicy,
  maxAge: 24 * 60 * 60 * 1000, // 24 hours
  path: '/',
  ...(cookieDomain ? { domain: cookieDomain } : {}),
});

export const getRefreshCookieOptions = () => ({
  httpOnly: true,
  secure: isSecure,
  sameSite: sameSitePolicy,
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days (sliding)
  path: `${envConfig.apiPrefix}/auth`, // Path-scoped strictly to /auth endpoints
  ...(cookieDomain ? { domain: cookieDomain } : {}),
});

export const getCsrfCookieOptions = () => ({
  httpOnly: false, // Must be readable by client JavaScript / Axios
  secure: isSecure,
  sameSite: sameSitePolicy,
  maxAge: 7 * 24 * 60 * 60 * 1000,
  path: '/',
  ...(cookieDomain ? { domain: cookieDomain } : {}),
});

export const setAuthCookies = (res, accessToken, refreshToken) => {
  if (accessToken) {
    res.cookie('token', accessToken, getAccessCookieOptions());
  }
  if (refreshToken) {
    res.cookie('refreshToken', refreshToken, getRefreshCookieOptions());
  }
  const csrfToken = generateSignedCsrfToken();
  res.cookie('XSRF-TOKEN', csrfToken, getCsrfCookieOptions());
  return csrfToken;
};

export const clearAuthCookies = (res) => {
  const { maxAge: _m1, ...accessClearOpts } = getAccessCookieOptions();
  const { maxAge: _m2, ...refreshClearOpts } = getRefreshCookieOptions();
  const { maxAge: _m3, ...csrfClearOpts } = getCsrfCookieOptions();
  res.clearCookie('token', accessClearOpts);
  res.clearCookie('refreshToken', refreshClearOpts);
  res.clearCookie('XSRF-TOKEN', csrfClearOpts);
};

// The website on another domain cannot read the cookie, so it gets the same value in the reply.
// Only allowed origins can read replies (CORS). A valid cookie is reused, so open tabs stay in step.
export const getCsrfToken = asyncHandler(async (req, res) => {
  const current = req.cookies?.['XSRF-TOKEN'];
  const csrfToken = verifySignedCsrfToken(current) ? current : generateSignedCsrfToken();
  res.setHeader('Cache-Control', 'no-store');
  res.cookie('XSRF-TOKEN', csrfToken, getCsrfCookieOptions());
  return sendSuccess(res, 'CSRF token generated successfully.', { csrfToken }, HTTP_STATUS.OK);
});

export const verifySignupOtp = asyncHandler(async (req, res) => {
  const result = await authService.verifySignupOtp(req.body, describeDevice(req));
  const csrfToken = setAuthCookies(res, result.accessToken, result.refreshToken);
  return sendSuccess(res, 'Mobile verified and user registered successfully.', { ...result, csrfToken }, HTTP_STATUS.CREATED);
});

export const login = asyncHandler(async (req, res) => {
  const result = await authService.login(req.body, describeDevice(req));
  const csrfToken = setAuthCookies(res, result.accessToken, result.refreshToken);
  return sendSuccess(res, 'Login successful.', { ...result, csrfToken }, HTTP_STATUS.OK);
});

export const forgotPassword = asyncHandler(async (req, res) => {
  const result = await authService.forgotPassword(req.body);
  return sendSuccess(res, result.message || 'If an account exists with these details, an OTP has been sent to its registered email.', result, HTTP_STATUS.OK);
});

export const verifyForgotOtp = asyncHandler(async (req, res) => {
  const result = await authService.verifyForgotOtp(req.body);
  return sendSuccess(res, result.message || 'OTP verified successfully.', result, HTTP_STATUS.OK);
});

export const resetPassword = asyncHandler(async (req, res) => {
  const result = await authService.resetPassword(req.body);
  return sendSuccess(res, result.message || 'Password reset successful.', result, HTTP_STATUS.OK);
});

const bearerToken = (req) => (req.headers.authorization?.startsWith('Bearer') ? req.headers.authorization.split(' ')[1] : null);

// Signs out this device only (its session ends); other devices stay signed in.
export const logout = asyncHandler(async (req, res) => {
  await authService.logout({
    refreshTokens: [req.cookies?.refreshToken, req.body?.refreshToken, bearerToken(req)],
    accessTokens: [bearerToken(req), req.cookies?.token, req.cookies?.jwt],
  });

  // Stop the access token of this session from working until it expires.
  const accessToken =
    (req.headers.authorization?.startsWith('Bearer') ? req.headers.authorization.split(' ')[1] : null) ||
    req.cookies?.token ||
    req.cookies?.jwt;
  await revokeAccessToken(accessToken);

  clearAuthCookies(res);
  return sendSuccess(res, 'Logged out successfully.', null, HTTP_STATUS.OK);
});

// Signs out every device of this shop: all sessions end, and this browser's cookies are cleared.
export const logoutAllDevices = asyncHandler(async (req, res) => {
  const result = await authService.logoutAll(req.user._id);
  await revokeAccessToken(bearerToken(req) || req.cookies?.token || req.cookies?.jwt);
  clearAuthCookies(res);
  return sendSuccess(res, result.message, null, HTTP_STATUS.OK);
});

export const changePassword = asyncHandler(async (req, res) => {
  const result = await authService.changePassword(req.user._id, req.body || {});
  // All sessions are now invalid; clear this browser's cookies as well.
  clearAuthCookies(res);
  return sendSuccess(res, result.message, null, HTTP_STATUS.OK);
});

export const refreshToken = asyncHandler(async (req, res) => {
  const token =
    req.cookies?.refreshToken ||
    req.body?.refreshToken ||
    (req.headers.authorization?.startsWith('Bearer') ? req.headers.authorization.split(' ')[1] : null);

  const result = await authService.refreshToken(token, describeDevice(req));

  const csrfToken = setAuthCookies(res, result.accessToken, result.refreshToken);

  return sendSuccess(res, 'Token refreshed successfully.', { ...result, csrfToken }, HTTP_STATUS.OK);
});

export const googleAuth = asyncHandler(async (req, res) => {
  const result = await authService.googleAuth(req.body, describeDevice(req));
  const csrfToken = setAuthCookies(res, result.accessToken, result.refreshToken);
  return sendSuccess(res, 'Google authentication evaluated.', { ...result, csrfToken }, HTTP_STATUS.OK);
});

export const completeGoogleProfile = asyncHandler(async (req, res) => {
  const result = await authService.completeGoogleSignup(req.body, describeDevice(req));
  const csrfToken = setAuthCookies(res, result.accessToken, result.refreshToken);
  return sendSuccess(res, 'Account profile completed successfully.', { ...result, csrfToken }, HTTP_STATUS.CREATED);
});

export const getProfile = asyncHandler(async (req, res) => {
  const user = await authService.getProfile(req.user._id);
  // Ensure client has a valid CSRF cookie if not present
  if (!req.cookies?.['XSRF-TOKEN']) {
    const csrfToken = generateSignedCsrfToken();
    res.cookie('XSRF-TOKEN', csrfToken, getCsrfCookieOptions());
  }
  return sendSuccess(res, 'User profile retrieved successfully.', user, HTTP_STATUS.OK);
});

export const updateProfile = asyncHandler(async (req, res) => {
  const user = await authService.updateProfile(req.user._id, req.body);
  return sendSuccess(res, 'User profile updated successfully.', user, HTTP_STATUS.OK);
});

export const checkEmailAvailability = asyncHandler(async (req, res) => {
  const email = req.query.email || req.body?.email;
  const result = await authService.checkEmailAvailability(email);
  const message = result.available
    ? 'Email address is available for registration.'
    : 'Email address is already registered.';
  return sendSuccess(res, message, result, HTTP_STATUS.OK);
});

export const initiateSignupOtp = asyncHandler(async (req, res) => {
  const { email, password, confirmPassword, termsAccepted } = req.body;
  const cleanEmail = email ? String(email).trim().toLowerCase() : '';
  logger.info(`[Signup OTP] Recipient: ${maskEmail(cleanEmail)}`);
  const result = await authService.initiateSignupOtp({ email: cleanEmail, password, confirmPassword, termsAccepted });
  return sendSuccess(res, result.message, result, HTTP_STATUS.OK);
});

export const resendSignupOtp = asyncHandler(async (req, res) => {
  const { email } = req.body;
  const cleanEmail = email ? String(email).trim().toLowerCase() : '';
  logger.info(`[Signup OTP] Resend Recipient: ${maskEmail(cleanEmail)}`);
  const result = await authService.resendSignupOtp({ email: cleanEmail });
  return sendSuccess(res, result.message, result, HTTP_STATUS.OK);
});

export const emailPasswordSignup = asyncHandler(async (req, res) => {
  const result = await authService.initiateSignupOtp(req.body);
  return sendSuccess(res, result.message, result, HTTP_STATUS.OK);
});

export const verifyEmail = asyncHandler(async (req, res) => {
  const { token } = req.body;
  const result = await authService.verifyEmailToken(token);
  return sendSuccess(res, result.message, result, HTTP_STATUS.OK);
});

export const resendVerificationEmail = asyncHandler(async (req, res) => {
  const { email } = req.body;
  const result = await authService.resendVerificationEmail(email);
  return sendSuccess(res, result.message, result, HTTP_STATUS.OK);
});

export const completeOnboarding = asyncHandler(async (req, res) => {
  // The device is already signed in: its session gets new tokens (no second session)
  const result = await authService.completeOnboarding(req.user._id, req.body, { ...describeDevice(req), sessionId: req.auth?.sid });
  const csrfToken = setAuthCookies(res, result.accessToken, result.refreshToken);
  return sendSuccess(res, 'Business details saved and onboarding completed successfully.', { ...result, csrfToken }, HTTP_STATUS.OK);
});

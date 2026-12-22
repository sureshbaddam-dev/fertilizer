import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { adminAuthService } from '../services/adminAuth.service.js';
import { adminActivityService } from '../services/adminActivity.service.js';
import { generateSignedCsrfToken } from '../../../utils/csrf.utils.js';
import { envConfig } from '../../../config/env.config.js';

const isProduction = process.env.NODE_ENV === 'production';

const ACCESS_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? 'none' : 'lax',
  maxAge: 24 * 60 * 60 * 1000, // 24 hours
  path: '/',
};

// The refresh cookie is only ever sent to the admin auth endpoints
const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? 'none' : 'lax',
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  path: `${envConfig.apiPrefix}/admin/auth`,
};
// Cookies set by earlier versions; removed at login and logout
const clearLegacyAdminCookies = (res) => {
  res.clearCookie('adminToken', { ...ACCESS_COOKIE_OPTIONS, maxAge: undefined });
  res.clearCookie('adminRefreshToken', { httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', path: '/' });
};

const CSRF_COOKIE_OPTIONS = {
  httpOnly: false,
  secure: isProduction,
  sameSite: isProduction ? 'none' : 'lax',
  maxAge: 7 * 24 * 60 * 60 * 1000,
  path: '/',
};

export const adminLogin = asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  let result;
  try {
    result = await adminAuthService.loginAdmin({ username, password }, req);
  } catch (err) {
    // Failed sign-ins are recorded for Admin Activity (never the password)
    await adminActivityService.recordLogin({ outcome: 'FAILED', identifier: typeof username === 'string' ? username : '', error: err, req });
    throw err;
  }
  await adminActivityService.recordLogin({ outcome: 'SUCCESS', identifier: username, user: result.user, req });

  clearLegacyAdminCookies(res);
  res.cookie('adminRefreshToken', result.refreshToken, REFRESH_COOKIE_OPTIONS);
  const csrfToken = generateSignedCsrfToken();
  res.cookie('XSRF-TOKEN', csrfToken, CSRF_COOKIE_OPTIONS);

  // The refresh token stays in its httpOnly cookie; the panel keeps only the short-lived access token
  const { refreshToken: _refresh, ...body } = result;
  return sendSuccess(res, 'Admin authentication successful.', { ...body, csrfToken }, HTTP_STATUS.OK);
});

export const refreshAdminToken = asyncHandler(async (req, res) => {
  const result = await adminAuthService.refreshAdminToken(req);
  res.cookie('adminRefreshToken', result.refreshToken, REFRESH_COOKIE_OPTIONS);
  const csrfToken = generateSignedCsrfToken();
  res.cookie('XSRF-TOKEN', csrfToken, CSRF_COOKIE_OPTIONS);
  const { refreshToken: _refresh, ...body } = result;
  return sendSuccess(res, 'Admin token refreshed successfully.', { ...body, csrfToken }, HTTP_STATUS.OK);
});

const clearAdminSessionCookies = (res) => {
  const { maxAge: _m2, ...refreshClear } = REFRESH_COOKIE_OPTIONS;
  const { maxAge: _m3, ...csrfClear } = CSRF_COOKIE_OPTIONS;
  clearLegacyAdminCookies(res);
  res.clearCookie('adminRefreshToken', refreshClear);
  res.clearCookie('XSRF-TOKEN', csrfClear);
};

export const adminLogout = asyncHandler(async (req, res) => {
  await adminAuthService.logoutAdmin(req);
  clearAdminSessionCookies(res);
  return sendSuccess(res, 'Admin logged out successfully.', null, HTTP_STATUS.OK);
});

// Every session of this admin ends after the change, this one included: its cookies are cleared like at logout
export const changeAdminPassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body || {};
  const result = await adminAuthService.changeAdminPassword(req.adminUser, req.adminSessionUsername, {
    currentPassword,
    newPassword,
    confirmPassword,
  });
  clearAdminSessionCookies(res);
  return sendSuccess(res, result.message, null, HTTP_STATUS.OK);
});

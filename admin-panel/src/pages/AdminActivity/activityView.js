// Pure helpers for the Admin Activity page.

export const SIGN_IN_REASONS = {
  INVALID_CREDENTIALS: 'Wrong username or password',
  ACCOUNT_DISABLED: 'Account deactivated',
  NOT_ADMIN: 'Not an admin account',
  NOT_PROVISIONED: 'Admin account missing',
  SERVER_ERROR: 'Server error',
};

export const ROLE_LABELS = {
  super_admin: 'Super admin',
  admin: 'Admin',
  finance_admin: 'Finance admin',
  support_admin: 'Support admin',
};

/** "COUPON_CREATED" -> "Coupon created" */
export const humanizeAction = (action) => {
  const text = String(action || '').toLowerCase().replace(/_/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : '';
};

/** Short browser description from a user agent, e.g. "Chrome on Windows" */
export const describeAgent = (ua) => {
  const s = String(ua || '');
  if (!s) return '';
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : /node|undici|curl|axios|okhttp|Dart/i.test(s) ? 'Script / app' : 'Browser';
  const os = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iOS' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
};

/** Pretty JSON for an audit value, or '' when there is none. */
export const formatValue = (v) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2));

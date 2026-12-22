import axios from 'axios';

const getBackendBase = () => {
  let envUrl = import.meta.env.VITE_API_URL ? import.meta.env.VITE_API_URL.trim() : '';
  if (envUrl) {
    envUrl = envUrl.replace(/\/+$/, '');
    if (envUrl.endsWith('/api/v1')) {
      envUrl = envUrl.substring(0, envUrl.length - '/api/v1'.length);
    }
    return envUrl;
  }
  // Production builds are stopped at build time without VITE_API_URL (build-tools/apiUrlCheck.mjs);
  // should one slip through, use this site's own address rather than a localhost one.
  if (import.meta.env.PROD) {
    console.error('API address is not configured for this build');
    return '';
  }
  const host = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'localhost';
  return `http://${host}:5000`;
};

const BACKEND_BASE = getBackendBase();
const API_BASE_URL = `${BACKEND_BASE}/api/v1/admin`;

export const VALID_ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin', 'support_admin'];

export const normalizeAdminRole = (role) =>
  typeof role === 'string' ? role.toLowerCase().trim() : '';

export const hasAllowedAdminRole = (role, allowedRoles = VALID_ADMIN_ROLES) => {
  const normalized = normalizeAdminRole(role);
  if (!normalized || !VALID_ADMIN_ROLES.includes(normalized)) return false;
  if (!Array.isArray(allowedRoles) || allowedRoles.length === 0) return true;
  return allowedRoles.map((r) => normalizeAdminRole(r)).includes(normalized);
};

// The admin access token is short-lived and kept in memory only (never in localStorage, where any
// script on the page could read it). After a reload it is obtained again from the refresh cookie.
let memoryAccessToken = null;

export const clearAdminSession = () => {
  memoryAccessToken = null;
  try {
    localStorage.removeItem('adminAccessToken');
    localStorage.removeItem('accessToken');
    localStorage.removeItem('adminToken');
    localStorage.removeItem('adminUser');
    localStorage.removeItem('token');
    localStorage.removeItem('user');
  } catch (_err) {
    // Ignore storage errors
  }
};

export const isAdminTokenExpired = (token) => {
  if (!token || typeof token !== 'string') return true;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return true;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(
      atob(base64)
        .split('')
        .map((c) => `%${(`00${c.charCodeAt(0).toString(16)}`).slice(-2)}`)
        .join('')
    );
    const decoded = JSON.parse(jsonPayload);
    if (!decoded || typeof decoded.exp !== 'number') return true;
    return decoded.exp * 1000 <= Date.now();
  } catch (_err) {
    return true;
  }
};

axios.defaults.withCredentials = true;
axios.defaults.xsrfCookieName = 'XSRF-TOKEN';
axios.defaults.xsrfHeaderName = 'X-XSRF-TOKEN';

let memoryCsrfToken = null;
let csrfRequest = null;
// The API usually runs on another domain, so its XSRF cookie cannot be read here: fetch the token instead
const ensureCsrfToken = async () => {
  if (readCookie('XSRF-TOKEN') || memoryCsrfToken) return;
  csrfRequest ||= axios.get(`${BACKEND_BASE}/api/v1/auth/csrf-token`, { withCredentials: true, __skipAuthRetry: true })
    .then((res) => { memoryCsrfToken = res.data?.data?.csrfToken || null; })
    .catch(() => {})
    .finally(() => { csrfRequest = null; });
  await csrfRequest;
};
const readCookie = (name) => {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
};

axios.interceptors.request.use(async (config) => {
  const method = String(config.method || 'get').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    await ensureCsrfToken();
    const xsrf = readCookie('XSRF-TOKEN') || memoryCsrfToken;
    if (xsrf && !config.headers['X-XSRF-TOKEN'] && !config.headers['x-xsrf-token']) {
      config.headers['X-XSRF-TOKEN'] = xsrf;
    }
  }
  return config;
});

let isHandlingUnauthorized = false;

let refreshRequest = null;

const REFRESH_LOCK = 'vedixa-admin-session-refresh';
const REFRESH_TIME_LIMIT_MS = 15000;

// One refresh request with a time limit. When the limit is reached the request is cancelled (or never sent,
// if it is still waiting for its CSRF token), so a refresh given up here cannot change the cookie later,
// after another tab has already gone ahead with it.
const sendRefresh = () => {
  const controller = new AbortController();
  let timer;
  const timeLimit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('The session refresh took too long'), { code: 'ECONNABORTED' }));
      controller.abort();
    }, REFRESH_TIME_LIMIT_MS);
  });
  const request = axios.post(`${API_BASE_URL}/auth/refresh`, {}, { withCredentials: true, __skipAuthRetry: true, signal: controller.signal });
  return Promise.race([request, timeLimit]).finally(() => clearTimeout(timer));
};

// Open admin tabs share the refresh cookie, so refreshes must not overlap across tabs either: the browser's
// Web Locks queue them, and the next tab's request then carries the cookie the previous refresh set.
// Without Web Locks (or if the browser refuses the lock) the refresh runs as before, within this tab only.
const refreshAcrossTabs = async () => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (typeof locks?.request !== 'function') return sendRefresh();
  let sent = false;
  try {
    return await locks.request(REFRESH_LOCK, () => { sent = true; return sendRefresh(); });
  } catch (err) {
    if (sent) throw err;
    return sendRefresh();
  }
};

// The server accepts each refresh cookie once; a second refresh sent while the first is still running
// looks like a copied cookie and ends every admin session. So all callers share one request at a time.
const refreshSessionOnce = () => {
  refreshRequest ||= refreshAcrossTabs().finally(() => { refreshRequest = null; });
  return refreshRequest;
};

// Interceptor to handle 401 Unauthorized globally and avoid request loops
axios.interceptors.response.use(
  (response) => response,
  async (error) => {
    const original = error.config || {};
    const url = String(original.url || '');
    // A replaced CSRF token: fetch the current one and repeat once (the server did nothing)
    if (error.response?.status === 403 && /csrf token/i.test(String(error.response?.data?.message || '')) && !original.__csrfRetry) {
      original.__csrfRetry = true;
      memoryCsrfToken = null;
      await ensureCsrfToken();
      return axios(original);
    }
    // An expired access token: get a new one with the refresh cookie and repeat the request once
    if (error.response?.status === 401 && !original.__authRetry && !original.__skipAuthRetry && !/\/auth\/(login|logout|refresh)/.test(url)) {
      original.__authRetry = true;
      try {
        const refreshed = await refreshSessionOnce();
        const data = refreshed.data?.data;
        if (data?.csrfToken) memoryCsrfToken = data.csrfToken;
        if (data?.accessToken) {
          memoryAccessToken = data.accessToken;
          original.headers = { ...(original.headers || {}), Authorization: `Bearer ${memoryAccessToken}` };
          return axios(original);
        }
      } catch (_refreshErr) {
        // fall through to the normal sign-out below
      }
    }
    if (error.response && error.response.status === 401) {
      const reqUrl = String(error.config?.url || '');
      const isLoginRequest = reqUrl.includes('/auth/login');
      const isLogoutRequest = reqUrl.includes('/auth/logout');
      const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
      const isLoginRoute =
        currentPath === '/' ||
        currentPath === '/login' ||
        currentPath === '/admin/login' ||
        currentPath.includes('/auth');

      if (!isLoginRequest && !isLogoutRequest) {
        clearAdminSession();
        if (!isHandlingUnauthorized && !isLoginRoute && typeof window !== 'undefined') {
          isHandlingUnauthorized = true;
          axios
            .post(`${API_BASE_URL}/auth/logout`, {}, { withCredentials: true })
            .catch(() => {})
            .finally(() => {
              window.location.replace('/admin/login');
            });
        }
      }
    }
    return Promise.reject(error);
  }
);

export const getStoredAdminToken = () => memoryAccessToken;

export const getStoredAdminUser = () => {
  try {
    const raw = localStorage.getItem('adminUser');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_err) {
    return null;
  }
};

const getAuthHeaders = () => {
  const token = getStoredAdminToken();
  return {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    withCredentials: true,
  };
};

export const adminApiService = {
  // Auth
  adminLogin: async (credentials = {}) => {
    const payload = {
      username: typeof credentials?.username === 'string' ? credentials.username.trim() : '',
      password: typeof credentials?.password === 'string' ? credentials.password : '',
    };
    const res = await axios.post(`${API_BASE_URL}/auth/login`, payload);
    const data = res.data?.data;
    if (data?.csrfToken) memoryCsrfToken = data.csrfToken;
    clearAdminSession();
    memoryAccessToken = data?.accessToken || null;
    if (data?.user) {
      localStorage.setItem('adminUser', JSON.stringify(data.user));
    }
    isHandlingUnauthorized = false;
    return data;
  },

  refreshAdminToken: async () => {
    const res = await refreshSessionOnce();
    const data = res.data?.data;
    if (data?.csrfToken) memoryCsrfToken = data.csrfToken;
    if (data?.accessToken) memoryAccessToken = data.accessToken;
    if (data?.user) {
      localStorage.setItem('adminUser', JSON.stringify(data.user));
    }
    isHandlingUnauthorized = false;
    return data;
  },

  adminLogout: async () => {
    try {
      await axios.post(`${API_BASE_URL}/auth/logout`, {}, getAuthHeaders());
    } finally {
      memoryCsrfToken = null;
      clearAdminSession();
    }
  },

  // After a successful change the server has ended every session of this admin, this one included,
  // so the session is cleared here too and the admin signs in again with the new password.
  // A refused change (wrong current password, weak password) is a 400 and leaves the session as it is.
  changeAdminPassword: async ({ currentPassword, newPassword, confirmPassword } = {}) => {
    const res = await axios.post(
      `${API_BASE_URL}/auth/change-password`,
      { currentPassword, newPassword, confirmPassword },
      getAuthHeaders()
    );
    memoryCsrfToken = null;
    clearAdminSession();
    return res.data;
  },

  // Dashboard & Stats
  getDashboardStats: async () => {
    const res = await axios.get(`${API_BASE_URL}/dashboard/stats`, getAuthHeaders());
    return res.data?.data;
  },

  getDashboardAnalytics: async () => {
    const res = await axios.get(`${API_BASE_URL}/dashboard/analytics`, getAuthHeaders());
    return res.data?.data;
  },

  getRecentActivity: async () => {
    const res = await axios.get(`${API_BASE_URL}/dashboard/activity`, getAuthHeaders());
    return res.data?.data;
  },

  // Users Management
  getUsersList: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/users`, {
      ...getAuthHeaders(),
      params,
    });
    return res.data?.data;
  },

  getUserDetails: async (userId) => {
    const res = await axios.get(`${API_BASE_URL}/users/${userId}`, getAuthHeaders());
    return res.data?.data;
  },

  toggleUserStatus: async (userId, isActive) => {
    const res = await axios.patch(`${API_BASE_URL}/users/${userId}/status`, { isActive }, getAuthHeaders());
    return res.data?.data;
  },

  // Database Backups & Recovery
  createDatabaseBackup: async () => {
    const res = await axios.post(`${API_BASE_URL}/backups/create`, {}, getAuthHeaders());
    return res.data?.data;
  },

  getBackupOverview: async () => {
    const res = await axios.get(`${API_BASE_URL}/backups/overview`, getAuthHeaders());
    return res.data?.data;
  },

  getBackupHistory: async () => {
    const res = await axios.get(`${API_BASE_URL}/backups`, getAuthHeaders());
    return res.data?.data;
  },

  getBackupDetails: async (backupId) => {
    const res = await axios.get(`${API_BASE_URL}/backups/${backupId}`, getAuthHeaders());
    return res.data?.data;
  },

  downloadBackup: async (backupId, fileName = 'DATABASE_BACKUP.json') => {
    const response = await axios.get(`${API_BASE_URL}/backups/${backupId}/download`, {
      ...getAuthHeaders(),
      responseType: 'blob',
    });
    const blob = response.data instanceof Blob ? response.data : new Blob([response.data]);
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  },

  deleteBackup: async (backupId, confirmationText = 'DELETE') => {
    const res = await axios.delete(`${API_BASE_URL}/backups/${backupId}`, {
      ...getAuthHeaders(),
      data: { confirmationText },
    });
    return res.data;
  },

  // Safe Missing-Records-Only Restore System
  analyzeRestore: async (backupId, targetUserId = 'ALL') => {
    const res = await axios.post(`${API_BASE_URL}/backups/${backupId}/restore/analyze`, { targetUserId }, getAuthHeaders());
    return res.data?.data;
  },

  executeRestore: async (backupId, payload) => {
    const res = await axios.post(`${API_BASE_URL}/backups/${backupId}/restore/execute`, payload, getAuthHeaders());
    return res.data?.data;
  },

  getRestoreHistory: async () => {
    const res = await axios.get(`${API_BASE_URL}/backups/restore/history`, getAuthHeaders());
    return res.data?.data;
  },

  /** One page of backups, newest first. params: { page, limit, type, status } */
  getBackupHistoryPage: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/backups`, { ...getAuthHeaders(), params: { page: 1, limit: 20, ...params } });
    return res.data?.data;
  },

  /** One search box for shops: name, owner, mobile, e-mail or shop ID. { items, total, page, limit } */
  searchBackupShops: async (search, params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/backups/shops`, { ...getAuthHeaders(), params: { search, limit: 10, ...params } });
    return res.data?.data;
  },

  /** What a shop backup of this shop would hold, counted now. */
  previewShopBackup: async (shopId) => {
    const res = await axios.get(`${API_BASE_URL}/backups/shop/preview`, { ...getAuthHeaders(), params: { shopId } });
    return res.data?.data;
  },

  /** Compares one shop of a backup with a destination shop. { sourceShopId?, destinationShopId } */
  previewShopRestore: async (backupId, body) => {
    const res = await axios.post(`${API_BASE_URL}/backups/${encodeURIComponent(backupId)}/shop-restore/preview`, body, getAuthHeaders());
    return res.data?.data;
  },

  /** Adds the missing records. body: { sourceShopId?, destinationShopId, confirmationText, planHash } */
  executeShopRestore: async (backupId, body) => {
    const res = await axios.post(`${API_BASE_URL}/backups/${encodeURIComponent(backupId)}/shop-restore/execute`, body, getAuthHeaders());
    return res.data?.data;
  },

  createShopBackup: async (userId) => {
    const res = await axios.post(`${API_BASE_URL}/backups/shop`, { userId }, getAuthHeaders());
    return res.data?.data;
  },

  verifyBackup: async (backupId) => {
    const res = await axios.post(`${API_BASE_URL}/backups/${encodeURIComponent(backupId)}/verify`, {}, getAuthHeaders());
    return res.data?.data;
  },

  getBackupSettings: async () => {
    const res = await axios.get(`${API_BASE_URL}/backups/settings`, getAuthHeaders());
    return res.data?.data;
  },

  updateBackupSchedule: async (enabled) => {
    const res = await axios.patch(`${API_BASE_URL}/backups/settings/schedule`, { enabled }, getAuthHeaders());
    return res.data?.data;
  },

  updateBackupStorageQuota: async (quotaMB) => {
    const res = await axios.patch(`${API_BASE_URL}/backups/settings/storage`, { quotaMB }, getAuthHeaders());
    return res.data?.data;
  },

  previewBackupRetention: async () => {
    const res = await axios.get(`${API_BASE_URL}/backups/retention/preview`, getAuthHeaders());
    return res.data?.data;
  },

  applyBackupRetention: async (confirmationText) => {
    const res = await axios.post(`${API_BASE_URL}/backups/retention/apply`, { confirmationText }, getAuthHeaders());
    return res.data?.data;
  },

  // System alerts (failed, skipped or corrupted backups): super_admin and admin
  getAdminAlerts: async ({ unreadOnly = false, limit = 20 } = {}) => {
    const res = await axios.get(`${API_BASE_URL}/alerts`, { ...getAuthHeaders(), params: { unreadOnly, limit } });
    return res.data?.data;
  },

  markAdminAlertRead: async (alertId) => {
    const res = await axios.patch(`${API_BASE_URL}/alerts/${encodeURIComponent(alertId)}/read`, {}, getAuthHeaders());
    return res.data?.data;
  },

  // Subscriptions & Pricing
  grantAdminSubscription: async (data) => {
    const res = await axios.post(`${API_BASE_URL}/subscriptions/grant-plan`, data, getAuthHeaders());
    return res.data?.data;
  },

  grantCustomDemoSubscription: async (data) => {
    const res = await axios.post(`${API_BASE_URL}/subscriptions/grant-demo`, data, getAuthHeaders());
    return res.data?.data;
  },

  pauseSubscription: async (userId) => {
    const res = await axios.post(`${API_BASE_URL}/subscriptions/pause`, { userId }, getAuthHeaders());
    return res.data?.data;
  },

  resumeSubscription: async (userId) => {
    const res = await axios.post(`${API_BASE_URL}/subscriptions/resume`, { userId }, getAuthHeaders());
    return res.data?.data;
  },

  cancelSubscription: async (userId, reason) => {
    const res = await axios.post(`${API_BASE_URL}/subscriptions/cancel`, { userId, reason }, getAuthHeaders());
    return res.data?.data;
  },

  revokeDemoSubscription: async (userId, reason) => {
    const res = await axios.post(`${API_BASE_URL}/subscriptions/revoke-demo`, { userId, reason }, getAuthHeaders());
    return res.data?.data;
  },

  getSubscriptionSettings: async () => {
    const res = await axios.get(`${API_BASE_URL}/subscription-settings`, getAuthHeaders());
    return res.data?.data;
  },

  updateSubscriptionSettings: async (data) => {
    const res = await axios.put(`${API_BASE_URL}/subscription-settings`, data, getAuthHeaders());
    return res.data?.data;
  },

  getSubscriptionHistory: async () => {
    const res = await axios.get(`${API_BASE_URL}/subscriptions/history`, getAuthHeaders());
    return res.data?.data;
  },

  getVisitorAnalytics: async (period = 'MONTH') => {
    const res = await axios.get(`${API_BASE_URL}/analytics/visitors?period=${period}`, getAuthHeaders());
    return res.data?.data;
  },

  // Payments
  getPaymentsList: async () => {
    const res = await axios.get(`${API_BASE_URL}/payments`, getAuthHeaders());
    return res.data?.data;
  },

  // Admins & Roles
  getAdminsList: async () => {
    const res = await axios.get(`${API_BASE_URL}/admins`, getAuthHeaders());
    return res.data?.data;
  },

  createAdminUser: async (data) => {
    const res = await axios.post(`${API_BASE_URL}/admins`, data, getAuthHeaders());
    return res.data?.data;
  },

  // Notifications
  sendUserNotification: async (data) => {
    const res = await axios.post(`${API_BASE_URL}/notifications/user`, data, getAuthHeaders());
    return res.data?.data;
  },

  /**
   * Sends a notification. Pass a FormData (promotional image/video) or a plain object; the server checks every rule.
   * Resolves to { notification, duplicate }.
   */
  sendAdminNotification: async (data) => {
    const res = await axios.post(`${API_BASE_URL}/notifications/send`, data, getAuthHeaders());
    return res.data?.data;
  },

  /** One page of sent notifications, newest first. params: { page, limit, audience, type } */
  getNotificationsHistory: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/notifications/history`, { ...getAuthHeaders(), params: { page: 1, limit: 10, ...params } });
    return res.data?.data;
  },

  /** Shops for the individual-recipient picker: { items, total, page, limit } */
  searchNotificationRecipients: async (search, params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/notifications/recipients`, { ...getAuthHeaders(), params: { search, limit: 8, ...params } });
    return res.data?.data;
  },

  // Paid advertisements (shown to shops as a Dashboard popup and in the bell's Promotions tab)
  /** One page of advertisements, newest first. params: { page, limit, status } -> { items, total, page, limit } */
  getAdvertisements: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/advertisements`, { ...getAuthHeaders(), params: { page: 1, limit: 20, ...params } });
    return res.data?.data;
  },

  getAdvertisement: async (id) => {
    const res = await axios.get(`${API_BASE_URL}/advertisements/${encodeURIComponent(id)}`, getAuthHeaders());
    return res.data?.data;
  },

  /** formData: from buildAdFormData. Saved as a draft. */
  createAdvertisement: async (formData) => {
    const res = await axios.post(`${API_BASE_URL}/advertisements`, formData, getAuthHeaders());
    return res.data?.data;
  },

  updateAdvertisement: async (id, formData) => {
    const res = await axios.patch(`${API_BASE_URL}/advertisements/${encodeURIComponent(id)}`, formData, getAuthHeaders());
    return res.data?.data;
  },

  activateAdvertisement: async (id) => {
    const res = await axios.post(`${API_BASE_URL}/advertisements/${encodeURIComponent(id)}/activate`, {}, getAuthHeaders());
    return res.data?.data;
  },

  pauseAdvertisement: async (id) => {
    const res = await axios.post(`${API_BASE_URL}/advertisements/${encodeURIComponent(id)}/pause`, {}, getAuthHeaders());
    return res.data?.data;
  },

  endAdvertisement: async (id) => {
    const res = await axios.post(`${API_BASE_URL}/advertisements/${encodeURIComponent(id)}/end`, {}, getAuthHeaders());
    return res.data?.data;
  },

  /** Districts, mandals and villages/towns that shops have saved, with shop counts. */
  getAdvertisementPlaces: async () => {
    const res = await axios.get(`${API_BASE_URL}/advertisements/places`, getAuthHeaders());
    return res.data?.data;
  },

  /** How many shops a targeting reaches now. body: { targetMode, targets?, targetShopIds? } */
  getAdvertisementAudience: async (body) => {
    const res = await axios.post(`${API_BASE_URL}/advertisements/audience`, body, getAuthHeaders());
    return res.data?.data;
  },

  getAdvertisementAnalytics: async (id) => {
    const res = await axios.get(`${API_BASE_URL}/advertisements/${encodeURIComponent(id)}/analytics`, getAuthHeaders());
    return res.data?.data;
  },

  /** Absolute address of a file the server stored locally (development); Cloudinary addresses pass through. */
  mediaUrl: (url) => (url && url.startsWith('/') ? `${BACKEND_BASE}${url}` : url || ''),

  // Audit Logs
  getAuditLogs: async () => {
    const res = await axios.get(`${API_BASE_URL}/audit-logs`, getAuthHeaders());
    return res.data?.data;
  },

  // System Settings
  getSystemSettings: async () => {
    const res = await axios.get(`${API_BASE_URL}/settings`, getAuthHeaders());
    return res.data?.data;
  },

  updateSystemSetting: async (key, value) => {
    const res = await axios.patch(`${API_BASE_URL}/settings`, { key, value }, getAuthHeaders());
    return res.data?.data;
  },

  // Support Requests & Unread Notifications
  getSupportTickets: async (queryArg = {}) => {
    let opts = {};
    if (typeof queryArg === 'string') {
      opts = { status: queryArg };
    } else if (queryArg && typeof queryArg === 'object') {
      opts = queryArg;
    }

    const { status, priority, category, search } = opts;
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const params = new URLSearchParams();

    if (status && status !== 'ALL') params.append('status', status);
    if (priority && priority !== 'ALL') params.append('priority', priority);
    if (category && category !== 'ALL') params.append('category', category);

    if (search && typeof search === 'string' && search.trim()) {
      params.append('search', search.trim());
    }
    
    const queryString = params.toString();
    const res = await axios.get(`${backendRoot}/support/admin/tickets${queryString ? `?${queryString}` : ''}`, getAuthHeaders());
    return res.data?.data?.tickets || [];
  },

  getSupportTicketById: async (ticketId) => {
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const res = await axios.get(`${backendRoot}/support/admin/tickets/${ticketId}`, getAuthHeaders());
    return res.data?.data?.ticket;
  },

  addAdminSupportReply: async (ticketId, message, status, attachments) => {
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const res = await axios.post(`${backendRoot}/support/admin/tickets/${ticketId}/reply`, { message, status, attachments }, getAuthHeaders());
    return res.data?.data?.ticket;
  },

  updateSupportTicketStatus: async (ticketId, status, adminReply) => {
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const res = await axios.patch(`${backendRoot}/support/admin/tickets/${ticketId}/status`, { status, adminReply }, getAuthHeaders());
    return res.data?.data?.ticket;
  },

  uploadSupportAttachment: async (formData) => {
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const headers = { ...getAuthHeaders().headers, 'Content-Type': 'multipart/form-data' };
    const res = await axios.post(`${backendRoot}/support/upload-attachment`, formData, { headers });
    return res.data?.data;
  },

  getUnreadSupportNotifications: async () => {
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const res = await axios.get(`${backendRoot}/support/admin/notifications/unread`, getAuthHeaders());
    return res.data?.data?.notifications || [];
  },

  // Coupons (super_admin, admin, finance_admin). The server validates every rule.
  /** params: { page, limit, search, status, type, sort, order } */
  getCoupons: async (params = {}) => {
    const res = await axios.get(`${BACKEND_BASE}/api/v1/subscriptions/admin/coupons`, { ...getAuthHeaders(), params });
    return res.data?.data;
  },

  getCoupon: async (couponId) => {
    const res = await axios.get(`${BACKEND_BASE}/api/v1/subscriptions/admin/coupons/${encodeURIComponent(couponId)}`, getAuthHeaders());
    return res.data?.data;
  },

  getCouponUsage: async (couponId, params = {}) => {
    const res = await axios.get(`${BACKEND_BASE}/api/v1/subscriptions/admin/coupons/${encodeURIComponent(couponId)}/usage`, { ...getAuthHeaders(), params });
    return res.data?.data;
  },

  createCoupon: async (data) => {
    const res = await axios.post(`${BACKEND_BASE}/api/v1/subscriptions/admin/coupons`, data, getAuthHeaders());
    return res.data?.data;
  },

  updateCoupon: async (couponId, data) => {
    const res = await axios.patch(`${BACKEND_BASE}/api/v1/subscriptions/admin/coupons/${encodeURIComponent(couponId)}`, data, getAuthHeaders());
    return res.data?.data;
  },

  setCouponActive: async (couponId, isActive) => {
    const res = await axios.patch(`${BACKEND_BASE}/api/v1/subscriptions/admin/coupons/${encodeURIComponent(couponId)}/status`, { isActive }, getAuthHeaders());
    return res.data?.data;
  },

  // Demo requests (super_admin, admin, finance_admin)
  /** params: { page, limit, search, status ('open' or a status), assigned ('me' | 'unassigned' | adminId), from, to, order } */
  getDemoRequests: async (params = {}) => {
    const res = await axios.get(`${BACKEND_BASE}/api/v1/subscriptions/admin/demo-requests`, { ...getAuthHeaders(), params });
    return res.data?.data;
  },

  getDemoRequest: async (id) => {
    const res = await axios.get(`${BACKEND_BASE}/api/v1/subscriptions/admin/demo-requests/${encodeURIComponent(id)}`, getAuthHeaders());
    return res.data?.data?.demoRequest;
  },

  getDemoAssignees: async () => {
    const res = await axios.get(`${BACKEND_BASE}/api/v1/subscriptions/admin/demo-requests/assignees`, getAuthHeaders());
    return res.data?.data?.admins || [];
  },

  /** body: { status, expectedStatus, note?, scheduledAt? } */
  setDemoRequestStatus: async (id, body) => {
    const res = await axios.patch(`${BACKEND_BASE}/api/v1/subscriptions/admin/demo-requests/${encodeURIComponent(id)}/status`, body, getAuthHeaders());
    return res.data?.data?.demoRequest;
  },

  assignDemoRequest: async (id, adminId) => {
    const res = await axios.patch(`${BACKEND_BASE}/api/v1/subscriptions/admin/demo-requests/${encodeURIComponent(id)}/assign`, { adminId: adminId || null }, getAuthHeaders());
    return res.data?.data?.demoRequest;
  },

  addDemoRequestNote: async (id, text) => {
    const res = await axios.post(`${BACKEND_BASE}/api/v1/subscriptions/admin/demo-requests/${encodeURIComponent(id)}/notes`, { text }, getAuthHeaders());
    return res.data?.data?.demoRequest;
  },

  approveDemoRequest: async (id, adminNotes = '') => {
    const res = await axios.post(`${BACKEND_BASE}/api/v1/subscriptions/admin/demo-requests/${encodeURIComponent(id)}/approve`, { adminNotes }, getAuthHeaders());
    return res.data?.data?.demoRequest;
  },

  // Admin Activity (super_admin, admin)
  getAdminActivitySummary: async () => {
    const res = await axios.get(`${API_BASE_URL}/activity/summary`, getAuthHeaders());
    return res.data?.data;
  },

  /** params: { page, limit, outcome, adminId, search, from, to } */
  getAdminSignIns: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/activity/logins`, { ...getAuthHeaders(), params });
    return res.data?.data;
  },

  /** params: { page, limit, action, targetType, adminId, search, from, to } */
  getAdminActions: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/activity/audit-logs`, { ...getAuthHeaders(), params });
    return res.data?.data;
  },

  // System Health (super_admin, admin): live checks, nothing cached
  getSystemHealth: async () => {
    const res = await axios.get(`${API_BASE_URL}/system/health`, getAuthHeaders());
    return res.data?.data;
  },

  // Announcements (super_admin, admin)
  getAnnouncements: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/announcements`, { ...getAuthHeaders(), params });
    return res.data?.data;
  },

  getAnnouncement: async (id) => {
    const res = await axios.get(`${API_BASE_URL}/announcements/${encodeURIComponent(id)}`, getAuthHeaders());
    return res.data?.data?.announcement;
  },

  /** body: { title, message, category, audience: 'ALL' | 'SELECTED', targetUserIds, scheduledAt } */
  createAnnouncement: async (body) => {
    const res = await axios.post(`${API_BASE_URL}/announcements`, body, getAuthHeaders());
    return res.data?.data?.announcement;
  },

  updateAnnouncement: async (id, body) => {
    const res = await axios.patch(`${API_BASE_URL}/announcements/${encodeURIComponent(id)}`, body, getAuthHeaders());
    return res.data?.data?.announcement;
  },

  publishAnnouncement: async (id) => {
    const res = await axios.post(`${API_BASE_URL}/announcements/${encodeURIComponent(id)}/publish`, {}, getAuthHeaders());
    return res.data?.data?.announcement;
  },

  unpublishAnnouncement: async (id) => {
    const res = await axios.post(`${API_BASE_URL}/announcements/${encodeURIComponent(id)}/unpublish`, {}, getAuthHeaders());
    return res.data?.data?.announcement;
  },

  // Shop Data Transfer: COPY only (super_admin)
  previewDataTransfer: async ({ sourceUserId, destinationUserId }) => {
    const res = await axios.post(`${API_BASE_URL}/data-transfer/preview`, { sourceUserId, destinationUserId }, getAuthHeaders());
    return res.data?.data?.preview;
  },

  executeDataTransfer: async ({ sourceUserId, destinationUserId, confirmationText }) => {
    const res = await axios.post(`${API_BASE_URL}/data-transfer`, { sourceUserId, destinationUserId, confirmationText }, getAuthHeaders());
    return res.data?.data?.transfer;
  },

  getDataTransfers: async (params = {}) => {
    const res = await axios.get(`${API_BASE_URL}/data-transfer/history`, { ...getAuthHeaders(), params });
    return res.data?.data;
  },

  getDataTransfer: async (id) => {
    const res = await axios.get(`${API_BASE_URL}/data-transfer/${encodeURIComponent(id)}`, getAuthHeaders());
    return res.data?.data?.transfer;
  },

  undoDataTransfer: async (id, confirmationText) => {
    const res = await axios.post(`${API_BASE_URL}/data-transfer/${encodeURIComponent(id)}/undo`, { confirmationText }, getAuthHeaders());
    return res.data?.data?.transfer;
  },

  markSupportNotificationRead: async (id) => {
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const res = await axios.patch(`${backendRoot}/support/admin/notifications/${id}/read`, {}, getAuthHeaders());
    return res.data;
  },
};

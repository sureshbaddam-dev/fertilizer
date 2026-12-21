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

  sendAdminNotification: async (data) => {
    const res = await axios.post(`${API_BASE_URL}/notifications/send`, data, getAuthHeaders());
    return res.data?.data;
  },

  getNotificationsHistory: async () => {
    const res = await axios.get(`${API_BASE_URL}/notifications/history`, getAuthHeaders());
    return res.data?.data;
  },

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

  markSupportNotificationRead: async (id) => {
    const backendRoot = API_BASE_URL.replace('/admin', '');
    const res = await axios.patch(`${backendRoot}/support/admin/notifications/${id}/read`, {}, getAuthHeaders());
    return res.data;
  },
};

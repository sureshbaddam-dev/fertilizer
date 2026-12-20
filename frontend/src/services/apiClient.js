import axios from 'axios';

export const getApiBaseUrl = () => {
  const envUrl = (typeof import.meta !== 'undefined' && (import.meta.env?.VITE_API_BASE_URL || import.meta.env?.VITE_API_URL))
    || (typeof process !== 'undefined' && (process.env?.VITE_API_BASE_URL || process.env?.VITE_API_URL)) || '';
  if (envUrl && envUrl.trim()) {
    let cleanUrl = envUrl.trim().replace(/\/+$/, '');
    if (!cleanUrl.endsWith('/api/v1')) {
      cleanUrl = `${cleanUrl}/api/v1`;
    }
    return cleanUrl;
  }
  // Production builds are stopped at build time without an API address (build-tools/apiUrlCheck.mjs);
  // should one slip through, use this site's own /api/v1 rather than a localhost address.
  if (import.meta.env?.PROD) {
    console.error('API address is not configured for this build');
    return '/api/v1';
  }
  let url = 'http://localhost:5000/api/v1';
  if (typeof window !== 'undefined' && window.location.hostname) {
    const currentHost = window.location.hostname;
    if (currentHost !== 'localhost' && currentHost !== '127.0.0.1') {
      return url.replace(/localhost|127\.0\.0\.1/, currentHost);
    }
  }
  return url;
};

const API_BASE_URL = getApiBaseUrl();

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000,
  withCredentials: true,
  xsrfCookieName: 'XSRF-TOKEN',
  xsrfHeaderName: 'X-XSRF-TOKEN',
  headers: {
    'Content-Type': 'application/json',
  },
});

function getCookie(name) {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(new RegExp('(^|;\\s*)(' + name + ')=([^;]*)'));
  return match ? decodeURIComponent(match[3]) : null;
}

const SAFE_METHODS = ['get', 'head', 'options'];

// When the API runs on another domain, its XSRF cookie is sent but cannot be read here.
// The server returns the same token in its replies; it is kept in memory only.
let memoryCsrfToken = null;
let csrfRequest = null;

const fetchCsrfToken = () => {
  csrfRequest ||= axios
    .get(`${API_BASE_URL}/auth/csrf-token`, { withCredentials: true, timeout: 15000 })
    .then((res) => { memoryCsrfToken = res.data?.data?.csrfToken || null; })
    .catch(() => { /* the request itself will report the problem */ })
    .finally(() => { csrfRequest = null; });
  return csrfRequest;
};

const isCsrfRejection = (error) =>
  error.response?.status === 403 && /csrf token/i.test(String(error.response?.data?.message || ''));

// Request Interceptor: Web client authenticates via HttpOnly cookies (withCredentials: true).
// JWT tokens are NEVER read from or written to localStorage.
apiClient.interceptors.request.use(
  async (config) => {
    // Attach the CSRF protection header to every request that changes something
    if (!SAFE_METHODS.includes(String(config.method || 'get').toLowerCase())) {
      if (!getCookie('XSRF-TOKEN') && !memoryCsrfToken) await fetchCsrfToken();
      const xsrf = getCookie('XSRF-TOKEN') || memoryCsrfToken;
      if (xsrf) config.headers['X-XSRF-TOKEN'] = xsrf;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

let isRefreshing = false;
let failedQueue = [];

const processQueue = (error) => {
  failedQueue.forEach((prom) => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve();
    }
  });
  failedQueue = [];
};

// Response Interceptor
apiClient.interceptors.response.use(
  (response) => {
    const token = response.data?.data?.csrfToken;
    if (token) memoryCsrfToken = token;
    return response.data;
  },
  async (error) => {
    const originalRequest = error.config;

    // Another tab signed in or out and changed the token: get the current one and try once more.
    // The server refused the request before doing anything, so repeating it is safe.
    if (isCsrfRejection(error) && originalRequest && !originalRequest._csrfRetry) {
      originalRequest._csrfRetry = true;
      memoryCsrfToken = null;
      await fetchCsrfToken();
      return apiClient(originalRequest);
    }

    if (error.response?.status === 401 && originalRequest && !originalRequest._retry) {
      const requestUrl = originalRequest.url || '';

      if (
        requestUrl.includes('/auth/refresh') ||
        requestUrl.includes('/auth/login') ||
        requestUrl.includes('/auth/signup') ||
        requestUrl.includes('/auth/verify-signup-otp') ||
        requestUrl.includes('/auth/complete-onboarding')
      ) {
        return Promise.reject({
          success: false,
          message: error.response?.data?.message || 'Authentication failed',
          statusCode: error.response?.status || 401,
        });
      }

      originalRequest._retry = true;

      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then(() => apiClient(originalRequest))
          .catch((err) => Promise.reject(err));
      }

      isRefreshing = true;

      try {
        const { authService } = await import('./authService');
        await authService.refreshToken();
        // Clear the flag before answering the queue: a 401 that arrives later starts its own refresh
        // instead of joining a queue that has already been answered (it would wait forever).
        isRefreshing = false;
        processQueue(null);
        return apiClient(originalRequest);
      } catch (refreshErr) {
        isRefreshing = false;
        processQueue(refreshErr);
        // Only a refused session ends the login; a network or server problem does not
        if (refreshErr?.statusCode !== 401) return Promise.reject(refreshErr);
        const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
        const isOnboarding = currentPath.includes('/shop-setup') || currentPath.includes('/signup') || currentPath.includes('/verify-otp');
        if (!isOnboarding) {
          try {
            const { authService } = await import('./authService');
            authService.handleForceLogout();
          } catch (_e) {
            // ignore force logout load errors
          }
        }
        return Promise.reject({
          success: false,
          message: error.response?.data?.message || refreshErr.message || 'Session expired. Please log in again.',
          statusCode: 401,
        });
      } finally {
        isRefreshing = false;
      }
    }

    const errorMessage =
      error.response?.data?.message ||
      error.response?.data?.error ||
      (typeof error.response?.data === 'string' ? error.response.data : null) ||
      error.message ||
      'An unexpected error occurred';

    const formattedError = {
      success: false,
      message: errorMessage,
      errors: error.response?.data?.errors || null,
      statusCode: error.response?.status || 500,
      ...(typeof error.response?.data === 'object' ? error.response.data : {}),
    };
    return Promise.reject(formattedError);
  }
);

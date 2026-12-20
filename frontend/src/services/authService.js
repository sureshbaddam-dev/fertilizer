import { apiClient } from './apiClient.js';
import { queryClient } from '../utils/queryClient.js';
import { normalizeUser } from '../utils/imageUtils.js';

let listeners = [];
let isInitializing = true;

const notifyListeners = () => {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch (_e) {
      // ignore individual listener failure
    }
  });
};


const REFRESH_LOCK = 'vedixa-website-session-refresh';
const REFRESH_TIME_LIMIT_MS = 15000;

// One refresh request with a time limit for the whole of it, including the wait for a CSRF token. When the
// limit is reached the request is cancelled (or never sent), so a refresh given up here cannot change the
// cookie later, after another tab has already gone ahead with it. A time-out does not end the session.
const sendRefresh = (payload) => {
  const controller = new AbortController();
  let timer;
  const timeLimit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject({ success: false, code: 'ECONNABORTED', statusCode: 408, message: 'The session refresh took too long. Please try again.' });
      controller.abort();
    }, REFRESH_TIME_LIMIT_MS);
  });
  const request = apiClient.post('/auth/refresh', payload, { signal: controller.signal });
  return Promise.race([request, timeLimit]).finally(() => clearTimeout(timer));
};

// Open tabs share the refresh cookie, and the server ends the session when a used one comes back. So
// refreshes must not overlap across tabs: the browser's Web Locks queue them, and the next tab's request
// then carries the cookie the previous refresh set. Without Web Locks (or if the browser refuses the lock)
// the refresh runs as before, within this tab only.
const refreshAcrossTabs = async (payload) => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (typeof locks?.request !== 'function') return sendRefresh(payload);
  let sent = false;
  try {
    return await locks.request(REFRESH_LOCK, () => { sent = true; return sendRefresh(payload); });
  } catch (err) {
    if (sent) throw err;
    return sendRefresh(payload);
  }
};

// Refreshes with the cookie started at the same time in this tab share one request
let cookieRefresh = null;
const refreshSession = (payload) => {
  if (payload.refreshToken) return refreshAcrossTabs(payload);
  cookieRefresh ||= refreshAcrossTabs(payload).finally(() => { cookieRefresh = null; });
  return cookieRefresh;
};

const saveTokens = (data) => {
  try {
    queryClient.clear();
  } catch (_e) {
    // ignore
  }
  if (typeof localStorage === 'undefined') return;
  // In cookie-based authentication, JWTs are NEVER stored in localStorage.
  // Store only non-sensitive user profile data in localStorage for fast UI rendering.
  if (data?.user) {
    const normalized = normalizeUser(data.user);
    localStorage.setItem('vedixa_user', JSON.stringify(normalized));
  }
  // Clear any legacy JWT tokens from localStorage
  localStorage.removeItem('vedixa_access_token');
  localStorage.removeItem('vedixa_refresh_token');
  localStorage.removeItem('mandhi_access_token');
  localStorage.removeItem('mandhi_refresh_token');
  localStorage.removeItem('mandhi_user');
};

const clearTokens = () => {
  try {
    queryClient.clear();
  } catch (_e) {
    // ignore
  }
  if (typeof localStorage === 'undefined') return;
  localStorage.removeItem('vedixa_user');
  localStorage.removeItem('vedixa_access_token');
  localStorage.removeItem('vedixa_refresh_token');
  localStorage.removeItem('mandhi_access_token');
  localStorage.removeItem('mandhi_refresh_token');
  localStorage.removeItem('mandhi_user');
};

export const authService = {
  get isInitializing() {
    return isInitializing;
  },

  subscribe(fn) {
    listeners.push(fn);
    return () => {
      listeners = listeners.filter((l) => l !== fn);
    };
  },


  async checkEmailAvailability(email, options = {}) {
    const { signal } = options;
    return await apiClient.get('/auth/check-email', { params: { email }, signal });
  },

  async signup(data) {
    return await apiClient.post('/auth/signup', data);
  },

  async initiateSignupOtp(data) {
    return await apiClient.post('/auth/signup/initiate-otp', data);
  },

  async signupEmail(data) {
    return await apiClient.post('/auth/signup/initiate-otp', data);
  },

  async resendSignupOtp(email) {
    return await apiClient.post('/auth/signup/resend-otp', { email });
  },

  async verifyEmail(token) {
    return await apiClient.post('/auth/verify-email', { token });
  },

  async resendVerification(email) {
    return await apiClient.post('/auth/resend-verification', { email });
  },

  async googleAuth(idToken) {
    clearTokens();
    const response = await apiClient.post('/auth/google', { idToken });
    if (response.success && response.data?.accessToken) {
      saveTokens(response.data);
      notifyListeners();
    }
    return response;
  },

  async completeGoogleSignup(data) {
    const response = await apiClient.post('/auth/google/complete-profile', data);
    if (response.success && response.data?.accessToken) {
      saveTokens(response.data);
      notifyListeners();
    }
    return response;
  },

  async verifySignupOtp(data) {
    const response = await apiClient.post('/auth/signup/verify-otp', data);
    if (response.success && response.data) {
      saveTokens(response.data);
      notifyListeners();
    }
    return response;
  },

  async completeOnboarding(data) {
    const response = await apiClient.post('/auth/complete-onboarding', data);
    if (response.success && response.data?.user) {
      saveTokens(response.data);
      notifyListeners();
    }
    return response;
  },

  async login(data) {
    clearTokens();
    const response = await apiClient.post('/auth/login', data);
    if (response.success && response.data?.accessToken) {
      saveTokens(response.data);
      notifyListeners();
    }
    return response;
  },

  async forgotPassword(data) {
    return await apiClient.post('/auth/forgot-password', data);
  },

  async verifyForgotOtp(data) {
    return await apiClient.post('/auth/verify-forgot-otp', data);
  },

  async resetPassword(data) {
    return await apiClient.post('/auth/reset-password', data);
  },

  async refreshToken(optionalRefreshToken = null) {
    try {
      const payload = optionalRefreshToken ? { refreshToken: optionalRefreshToken } : {};
      const response = await refreshSession(payload);
      const resPayload = response?.data || response;
      if (resPayload?.user) {
        const normalized = normalizeUser(resPayload.user);
        localStorage.setItem('vedixa_user', JSON.stringify(normalized));
      }
      notifyListeners();
      return resPayload;
    } catch (err) {
      if (err?.statusCode === 401) {
        clearTokens();
        notifyListeners();
      }
      throw err;
    }
  },

  async logout() {
    try {
      await apiClient.post('/auth/logout', {});
    } catch (_err) {
      // Continue cleanup regardless
    } finally {
      clearTokens();
      notifyListeners();
    }
  },

  // Ends the shop's sessions on every device (this one too). Only a confirmed sign-out clears this browser;
  // if the request fails, the user stays signed in here and can try again.
  async logoutAllDevices() {
    const res = await apiClient.post('/auth/logout-all', {});
    clearTokens();
    notifyListeners();
    return res;
  },

  handleForceLogout() {
    clearTokens();
    notifyListeners();
  },

  getCurrentUser() {
    if (typeof localStorage === 'undefined') return null;
    const userStr = localStorage.getItem('vedixa_user');
    if (!userStr) return null;
    try {
      return normalizeUser(JSON.parse(userStr));
    } catch (_e) {
      return null;
    }
  },

  getAccessToken() {
    return null; // JWTs are now securely stored in HttpOnly cookies
  },

  isAuthenticated() {
    return !!this.getCurrentUser();
  },

  async initAuth() {
    try {
      // 1. One-time legacy session migration:
      // If a legacy refresh token exists in localStorage, use it once to establish HttpOnly cookies.
      // We NEVER pass or use access tokens for refreshing.
      const legacyRefreshToken =
        localStorage.getItem('vedixa_refresh_token') ||
        localStorage.getItem('mandhi_refresh_token');

      if (legacyRefreshToken) {
        // Multi-tab concurrency guard: check if another tab is already running migration
        const migrationLockKey = 'vedixa_migrating_lock';
        const activeLock = localStorage.getItem(migrationLockKey);
        const isLockFresh = activeLock && Date.now() - parseInt(activeLock, 10) < 5000;

        if (!isLockFresh) {
          localStorage.setItem(migrationLockKey, String(Date.now()));
          try {
            await this.refreshToken(legacyRefreshToken);
            // Purge legacy token keys immediately after successful cookie establishment
            localStorage.removeItem('vedixa_access_token');
            localStorage.removeItem('vedixa_refresh_token');
            localStorage.removeItem('mandhi_access_token');
            localStorage.removeItem('mandhi_refresh_token');
            localStorage.removeItem('mandhi_user');
            localStorage.removeItem(migrationLockKey);
          } catch (_migErr) {
            localStorage.removeItem(migrationLockKey);
            // If migration fails (e.g. race condition where another tab rotated the token first),
            // verify if valid cookies are already active before nuking the session.
            try {
              const checkRes = await this.getProfile();
              if (checkRes?.data || checkRes) {
                // Another tab successfully migrated; purge obsolete storage keys safely
                localStorage.removeItem('vedixa_access_token');
                localStorage.removeItem('vedixa_refresh_token');
                localStorage.removeItem('mandhi_access_token');
                localStorage.removeItem('mandhi_refresh_token');
                localStorage.removeItem('mandhi_user');
              } else {
                clearTokens();
                return;
              }
            } catch (_probeErr) {
              // Genuinely invalid session: clean up all storage and require fresh login
              clearTokens();
              return;
            }
          }
        }
      }

      // 2. Validate current session via /auth/me with HttpOnly cookies
      try {
        const res = await this.getProfile();
        const profileData = res?.data || res;
        if (profileData) {
          const normalized = normalizeUser(profileData);
          localStorage.setItem('vedixa_user', JSON.stringify(normalized));
        }
      } catch (err) {
        // If access cookie expired, attempt silent refresh via HttpOnly refresh cookie
        if (err?.statusCode === 401 || err?.response?.status === 401) {
          try {
            // refreshToken() itself ends the session when the server refuses it
            const refData = await this.refreshToken();
            if (refData?.user) {
              const normalized = normalizeUser(refData.user);
              localStorage.setItem('vedixa_user', JSON.stringify(normalized));
            }
          } catch (_refErr) {
            // Server not reachable: keep the session, the next request decides
          }
        }
      }
    } catch (_err) {
      clearTokens();
    } finally {
      isInitializing = false;
      notifyListeners();
    }
  },

  async getProfile() {
    return await apiClient.get('/auth/me');
  },

  async updateProfile(data) {
    const res = await apiClient.put('/auth/me', data);
    if (res.success && res.data) {
      const normalized = normalizeUser(res.data);
      localStorage.setItem('vedixa_user', JSON.stringify(normalized));
      notifyListeners();
    }
    return res;
  },

  // The server ends every session after a password change, so clear this one too.
  async changePassword({ currentPassword, newPassword, confirmPassword }) {
    const res = await apiClient.post('/auth/change-password', { currentPassword, newPassword, confirmPassword });
    clearTokens();
    notifyListeners();
    return res;
  },
};

// Initialize session check on boot in browser environment
if (typeof window !== 'undefined') {
  authService.initAuth();
}



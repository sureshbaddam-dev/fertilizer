import { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { authService } from '../services/authService';
import { normalizeUser } from '../utils/imageUtils';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const queryClient = useQueryClient();

  // Non-sensitive user profile from persistent cache for instant UI rendering
  const [user, setUser] = useState(() => {
    const raw = authService.getCurrentUser();
    return normalizeUser(raw);
  });
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);

  // Sync state helper
  const applyAuthData = useCallback(
    (userData) => {
      const normalized = normalizeUser(userData);
      setUser(normalized);
      if (normalized) {
        queryClient.setQueryData(['user-profile'], { success: true, data: normalized });
      }
    },
    [queryClient]
  );

  // App startup / bootstrap session check via HttpOnly cookies
  useEffect(() => {
    let isMounted = true;

    const bootstrapAuth = async () => {
      try {
        const storedUser = authService.getCurrentUser();

        // Optimistically set initial normalized user from cache for immediate render
        if (storedUser && isMounted) {
          applyAuthData(storedUser);
        }

        // Validate and refresh session through cookies /me or /refresh
        await authService.initAuth();

        const currentUser = authService.getCurrentUser();
        if (isMounted) {
          if (currentUser) {
            applyAuthData(currentUser);
          } else {
            setUser(null);
          }
        }
      } catch (err) {
        console.warn('[AuthContext] Session bootstrap error:', err);
        if (isMounted) {
          setUser(null);
        }
      } finally {
        if (isMounted) {
          setIsAuthReady(true);
        }
      }
    };

    bootstrapAuth();

    // Listen to external auth events (e.g. force logout from 401 interceptor)
    const unsubscribe = authService.subscribe(() => {
      if (!isMounted) return;
      const curUser = authService.getCurrentUser();
      if (!curUser) {
        setUser(null);
      } else {
        applyAuthData(curUser);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [applyAuthData]);

  // Login handler
  const login = useCallback(
    async (credentials) => {
      setAuthLoading(true);
      try {
        const response = await authService.login(credentials);
        if (response.success && response.data) {
          const resData = response.data;
          const userPayload = resData.user || resData;
          const normalized = normalizeUser(userPayload);
          setUser(normalized);
          setIsAuthReady(true);

          queryClient.setQueryData(['user-profile'], { success: true, data: normalized });
          try {
            queryClient.invalidateQueries({ queryKey: ['shop-settings-global'] });
            queryClient.invalidateQueries({ queryKey: ['my-subscription'] });
          } catch (_e) {
            /* ignore cache invalidation error */
          }
        }
        return response;
      } finally {
        setAuthLoading(false);
      }
    },
    [queryClient]
  );

  // Google Auth handler
  const loginWithGoogle = useCallback(
    async (idToken) => {
      setAuthLoading(true);
      try {
        const response = await authService.googleAuth(idToken);
        if (response.success && response.data) {
          const resData = response.data;
          const userPayload = resData.user || resData;
          const normalized = normalizeUser(userPayload);
          setUser(normalized);
          setIsAuthReady(true);

          queryClient.setQueryData(['user-profile'], { success: true, data: normalized });
          try {
            queryClient.invalidateQueries({ queryKey: ['shop-settings-global'] });
            queryClient.invalidateQueries({ queryKey: ['my-subscription'] });
          } catch (_e) {
            /* ignore cache invalidation error */
          }
        }
        return response;
      } finally {
        setAuthLoading(false);
      }
    },
    [queryClient]
  );

  // Logout handler
  const logout = useCallback(async () => {
    setAuthLoading(true);
    try {
      await authService.logout();
    } finally {
      setUser(null);
      queryClient.clear();
      setAuthLoading(false);
    }
  }, [queryClient]);

  // Update user profile reactively
  const updateUser = useCallback(
    (newUserData) => {
      const merged = { ...(user || {}), ...(newUserData || {}) };
      const normalized = normalizeUser(merged);
      setUser(normalized);
      localStorage.setItem('vedixa_user', JSON.stringify(normalized));
      queryClient.setQueryData(['user-profile'], { success: true, data: normalized });
    },
    [user, queryClient]
  );

  const isAuthenticated = Boolean(user);

  const contextValue = useMemo(
    () => ({
      user,
      token: isAuthenticated ? 'cookie_session' : null,
      isAuthenticated,
      isAuthReady,
      authLoading,
      login,
      loginWithGoogle,
      logout,
      updateUser,
    }),
    [user, isAuthenticated, isAuthReady, authLoading, login, loginWithGoogle, logout, updateUser]
  );

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

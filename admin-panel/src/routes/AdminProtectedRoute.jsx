import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import {
  adminApiService,
  clearAdminSession,
  getStoredAdminToken,
  hasAllowedAdminRole,
  isAdminTokenExpired,
} from '../services/adminApiService';

const AdminAuthContext = createContext({ adminUser: null });

export const useAdminAuth = () => useContext(AdminAuthContext);

export function AdminRoleGuard({ allowedRoles, children }) {
  const { adminUser } = useAdminAuth();
  if (!hasAllowedAdminRole(adminUser?.role, allowedRoles)) {
    return <Navigate to="/admin/dashboard" replace />;
  }
  return children;
}

export default function AdminProtectedRoute({ children }) {
  const [authState, setAuthState] = useState({ status: 'checking', user: null });
  const verifiedTokenRef = useRef(null);
  const location = useLocation();

  useEffect(() => {
    let isMounted = true;
    const storedToken = getStoredAdminToken();

    // Avoid redundant backend session call during in-app navigation only if we already verified
    // this exact in-memory token with the backend and it has not expired. Expired tokens are renewed
    // automatically by the API client, so navigation does not need to call the server.
    if (
      authState.status === 'authenticated' &&
      authState.user &&
      storedToken &&
      storedToken === verifiedTokenRef.current &&
      !isAdminTokenExpired(storedToken)
    ) {
      return undefined;
    }

    const verifySession = async () => {
      try {
        // Authoritative backend verification (signature, expiry, MongoDB user status & role)
        const res = await adminApiService.refreshAdminToken();
        if (res?.user && hasAllowedAdminRole(res.user.role)) {
          verifiedTokenRef.current = res.accessToken || getStoredAdminToken();
          if (isMounted) {
            setAuthState({ status: 'authenticated', user: res.user });
          }
        } else {
          verifiedTokenRef.current = null;
          clearAdminSession();
          if (isMounted) {
            setAuthState({ status: 'unauthenticated', user: null });
          }
        }
      } catch (_err) {
        verifiedTokenRef.current = null;
        clearAdminSession();
        if (isMounted) {
          setAuthState({ status: 'unauthenticated', user: null });
        }
      }
    };

    verifySession();

    return () => {
      isMounted = false;
    };
  }, [location.pathname, authState.status, authState.user]);

  if (authState.status === 'checking') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center font-sans">
        <div className="w-8 h-8 border-4 border-emerald-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (authState.status !== 'authenticated' || !authState.user) {
    return <Navigate to="/admin/login" state={{ from: location }} replace />;
  }

  return (
    <AdminAuthContext.Provider value={{ adminUser: authState.user }}>
      {children}
    </AdminAuthContext.Provider>
  );
}

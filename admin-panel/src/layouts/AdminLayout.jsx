import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom';
import {
  Bell,
  LogOut,
  Menu,
  X,
  Clock,
  KeyRound,
  PanelLeftClose,
  PanelLeftOpen,
  ChevronRight,
  ShieldAlert,
  LifeBuoy,
} from 'lucide-react';
import { adminApiService, clearAdminSession } from '../services/adminApiService';
import { useAdminAuth } from '../routes/AdminProtectedRoute';
import BrandLogo from './BrandLogo';
import { formatISTTime, formatCurrentISTDateHeader } from '../utils/adminDateUtils';
import { navigationFor, findNavItem, CORE_ADMIN_ROLES, SIDEBAR_COLLAPSED_KEY } from './adminNavigation';

const ROLE_LABELS = { super_admin: 'Super Admin', admin: 'Admin', finance_admin: 'Finance Admin', support_admin: 'Support Admin' };
const readCollapsed = () => {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
};

/** Runs `fn` now, every `ms`, and when the tab becomes visible again; skipped while the tab is hidden. */
const usePolling = (fn, ms, isEnabled = true) => {
  const busy = useRef(false);
  const run = useCallback(async () => {
    if (!isEnabled || busy.current || (typeof document !== 'undefined' && document.hidden)) return;
    busy.current = true;
    try {
      await fn();
    } catch {
      // A failed poll is retried on the next tick
    } finally {
      busy.current = false;
    }
  }, [fn, isEnabled]);
  useEffect(() => {
    if (!isEnabled) return undefined;
    run();
    const timer = setInterval(run, ms);
    const onVisible = () => { if (!document.hidden) run(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [run, ms, isEnabled]);
  return run;
};

// Header content and page content share one column: same width limit and side padding, so they line up
const PAGE_COLUMN = 'mx-auto w-full min-w-0 max-w-7xl px-3 sm:px-5 lg:px-6';

export default function AdminLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const { adminUser } = useAdminAuth();
  const currentUser = adminUser || { ownerName: 'Admin', role: '' };
  const role = String(currentUser.role || '').toLowerCase();
  const canSeeSystemAlerts = CORE_ADMIN_ROLES.includes(role);

  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(readCollapsed);
  const [isBellOpen, setIsBellOpen] = useState(false);
  const [isLogoutModalOpen, setIsLogoutModalOpen] = useState(false);
  const [supportNotifications, setSupportNotifications] = useState([]);
  const [systemAlerts, setSystemAlerts] = useState({ items: [], unreadCount: 0 });

  const refreshSupport = usePolling(
    useCallback(async () => setSupportNotifications((await adminApiService.getUnreadSupportNotifications()) || []), []),
    30000
  );
  const refreshAlerts = usePolling(
    useCallback(async () => setSystemAlerts((await adminApiService.getAdminAlerts({ unreadOnly: true, limit: 10 })) || { items: [], unreadCount: 0 }), []),
    60000,
    canSeeSystemAlerts
  );

  useEffect(() => {
    setIsMobileOpen(false);
    setIsBellOpen(false);
  }, [location.pathname]);

  // While the mobile drawer is open the page behind it does not scroll, and Escape closes it
  useEffect(() => {
    if (!isMobileOpen) return undefined;
    const root = document.documentElement;
    const previous = root.style.overflow;
    root.style.overflow = 'hidden';
    const onKey = (e) => { if (e.key === 'Escape') setIsMobileOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => {
      root.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
    };
  }, [isMobileOpen]);

  const toggleCollapsed = () => {
    setIsCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        // Not stored (private window): the choice lasts for this visit
      }
      return next;
    });
  };

  const handleConfirmLogout = async () => {
    try {
      await adminApiService.adminLogout();
    } catch {
      // Signed out locally either way
    } finally {
      clearAdminSession();
      setIsLogoutModalOpen(false);
      navigate('/admin/login', { replace: true });
    }
  };

  const openSupportNotification = async (notif) => {
    try {
      await adminApiService.markSupportNotificationRead(notif._id);
    } catch {
      // Opening the ticket matters more than the read mark
    }
    setIsBellOpen(false);
    refreshSupport();
    navigate('/admin/support');
  };

  const openSystemAlert = async (alert) => {
    try {
      await adminApiService.markAdminAlertRead(alert._id);
    } catch {
      // Still open the page
    }
    setIsBellOpen(false);
    refreshAlerts();
    navigate('/admin/backups');
  };

  const groups = navigationFor(role);
  const badges = { support: supportNotifications.length };
  const current = findNavItem(location.pathname);
  const bellCount = supportNotifications.length + (canSeeSystemAlerts ? systemAlerts.unreadCount || 0 : 0);

  const sidebar = (isDrawer) => {
    const narrow = !isDrawer && isCollapsed;
    return (
      <div className="flex h-full flex-col bg-navy-900 text-slate-100">
        <div className={`flex shrink-0 items-center border-b border-navy-700 ${narrow ? 'h-16 justify-center px-2' : 'h-[88px] justify-between px-4'}`}>
          <BrandLogo isCompact={narrow} />
          {isDrawer && (
            <button onClick={() => setIsMobileOpen(false)} className="rounded-md p-1.5 text-slate-100 hover:bg-navy-700 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-400" aria-label="Close menu">
              <X className="h-5 w-5" />
            </button>
          )}
        </div>

        <nav className="nav-scroll flex-1 space-y-5 overflow-y-auto px-3 py-4" aria-label="Admin sections">
          {groups.map((group) => (
            <div key={group.id}>
              {narrow ? (
                <div className="mx-2 mb-2 border-t border-navy-700" aria-hidden="true" />
              ) : (
                <p className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-slate-300">{group.title}</p>
              )}
              <ul className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const count = item.badge ? badges[item.badge] || 0 : 0;
                  return (
                    <li key={item.path}>
                      <NavLink
                        to={item.path}
                        end={item.exact}
                        title={narrow ? item.label : undefined}
                        className={({ isActive }) => `group relative flex h-9 items-center rounded-lg text-[13px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-teal-400 ${
                          narrow ? 'justify-center' : 'gap-2.5 px-2.5'
                        } ${isActive
                          ? 'bg-teal-500/20 font-semibold text-white ring-1 ring-inset ring-teal-400/40'
                          : 'font-medium text-slate-100 hover:bg-navy-700 hover:text-white'}`}
                      >
                        {({ isActive }) => (
                          <>
                            {isActive && <span className="absolute inset-y-1.5 left-0 w-1 rounded-r-full bg-teal-400" aria-hidden="true" />}
                            <Icon className={`h-4 w-4 shrink-0 ${isActive ? 'text-teal-300' : 'text-slate-200 group-hover:text-teal-200'}`} aria-hidden="true" />
                            {!narrow && <span className="truncate">{item.label}</span>}
                            {count > 0 && (
                              <span className={`rounded-full bg-rose-500 text-[10px] font-semibold text-white ${narrow ? 'absolute right-1 top-1 h-2 w-2' : 'ml-auto px-1.5 py-0.5'}`}>
                                {narrow ? '' : count}
                              </span>
                            )}
                          </>
                        )}
                      </NavLink>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="shrink-0 space-y-1 border-t border-navy-700 p-3">
          {!isDrawer && (
            <button
              onClick={toggleCollapsed}
              className={`flex h-9 w-full items-center rounded-lg text-[13px] text-slate-100 hover:bg-navy-700 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-400 ${narrow ? 'justify-center' : 'gap-2.5 px-2.5'}`}
              aria-label={narrow ? 'Expand sidebar' : 'Collapse sidebar'}
              title={narrow ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              {narrow ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
              {!narrow && <span>Collapse</span>}
            </button>
          )}
          <button
            onClick={() => setIsLogoutModalOpen(true)}
            className={`flex h-9 w-full items-center rounded-lg text-[13px] text-slate-100 hover:bg-rose-500/20 hover:text-rose-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-rose-400 ${narrow ? 'justify-center' : 'gap-2.5 px-2.5'}`}
            title={narrow ? 'Logout' : undefined}
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            {!narrow && <span>Logout</span>}
          </button>
        </div>
      </div>
    );
  };

  return (
    // The document is the one page scroller. The shell clips sideways overflow with overflow-x: clip, which (unlike
    // overflow-x: hidden) does not create a scroll container, so the sidebar and header stay sticky to the viewport.
    <div className="flex min-h-dvh w-full overflow-x-clip bg-slate-50 font-sans text-slate-800 antialiased">
      {/* Desktop sidebar: viewport height, stays in place; only its menu scrolls */}
      <aside className={`sticky top-0 z-40 hidden h-dvh shrink-0 self-start transition-[width] duration-200 lg:block ${isCollapsed ? 'w-[68px]' : 'w-64'}`}>
        {sidebar(false)}
      </aside>

      {/* Mobile drawer */}
      {isMobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation menu">
          <div className="absolute inset-0 bg-slate-900/60" onClick={() => setIsMobileOpen(false)} aria-hidden="true" />
          <aside className="absolute inset-y-0 left-0 w-72 shadow-2xl">{sidebar(true)}</aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 w-full shrink-0 border-b border-slate-200 bg-white/95 backdrop-blur">
          <div className={PAGE_COLUMN + ' flex h-14 items-center justify-between'}>
          <div className="flex min-w-0 items-center gap-2">
            <button onClick={() => setIsMobileOpen(true)} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 lg:hidden" aria-label="Open navigation menu">
              <Menu className="h-5 w-5" />
            </button>
            {current && (
              <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-sm">
                <span className="hidden truncate text-slate-400 sm:inline">{current.group.title}</span>
                <ChevronRight className="hidden h-3.5 w-3.5 shrink-0 text-slate-300 sm:inline" aria-hidden="true" />
                <span className="truncate font-semibold text-slate-800">{current.item.label}</span>
              </nav>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
            <span className="hidden rounded-md bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600 lg:inline">{formatCurrentISTDateHeader()}</span>

            <div className="relative">
              <button
                onClick={() => setIsBellOpen((v) => !v)}
                className="relative rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                aria-label={`Notifications${bellCount ? ` (${bellCount} unread)` : ''}`}
                aria-expanded={isBellOpen}
              >
                <Bell className="h-4 w-4" />
                {bellCount > 0 && (
                  <span className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-semibold text-white">
                    {bellCount > 99 ? '99+' : bellCount}
                  </span>
                )}
              </button>
              {isBellOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setIsBellOpen(false)} aria-hidden="true" />
                  <div className="absolute right-0 z-50 mt-2 w-[calc(100vw-1.5rem)] max-w-sm rounded-xl border border-slate-200 bg-white shadow-raised sm:w-96">
                    {canSeeSystemAlerts && (
                      <section>
                        <h4 className="flex items-center gap-1.5 border-b border-slate-100 px-4 py-2.5 text-xs font-semibold text-slate-800">
                          <ShieldAlert className="h-3.5 w-3.5 text-rose-600" /> System alerts
                          <span className="ml-auto text-[11px] font-medium text-slate-400">{systemAlerts.unreadCount || 0} unread</span>
                        </h4>
                        <div className="max-h-48 divide-y divide-slate-100 overflow-y-auto">
                          {(systemAlerts.items || []).length === 0 ? (
                            <p className="px-4 py-4 text-center text-xs text-slate-400">No unread system alerts</p>
                          ) : (
                            systemAlerts.items.map((a) => (
                              <button key={a._id} onClick={() => openSystemAlert(a)} className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-slate-50">
                                <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${a.severity === 'CRITICAL' ? 'bg-rose-500' : 'bg-amber-500'}`} />
                                <span className="min-w-0">
                                  <span className="block truncate text-xs font-semibold text-slate-800">{a.title}</span>
                                  <span className="line-clamp-2 block text-[11px] text-slate-500">{a.message}</span>
                                  <span className="mt-0.5 flex items-center gap-1 text-[10px] text-slate-400"><Clock className="h-3 w-3" />{formatISTTime(a.createdAt)}</span>
                                </span>
                              </button>
                            ))
                          )}
                        </div>
                      </section>
                    )}
                    <section>
                      <h4 className="flex items-center gap-1.5 border-y border-slate-100 px-4 py-2.5 text-xs font-semibold text-slate-800">
                        <LifeBuoy className="h-3.5 w-3.5 text-teal-600" /> Support
                        <span className="ml-auto text-[11px] font-medium text-slate-400">{supportNotifications.length} unread</span>
                      </h4>
                      <div className="max-h-56 divide-y divide-slate-100 overflow-y-auto">
                        {supportNotifications.length === 0 ? (
                          <p className="px-4 py-4 text-center text-xs text-slate-400">No pending support notifications</p>
                        ) : (
                          supportNotifications.map((n) => (
                            <button key={n._id} onClick={() => openSupportNotification(n)} className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-slate-50">
                              <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-amber-500" />
                              <span className="min-w-0">
                                <span className="block truncate text-xs font-semibold text-slate-800">{n.subject}</span>
                                <span className="block truncate text-[11px] text-slate-500">From: {n.userName} ({n.userMobile})</span>
                                <span className="mt-0.5 flex items-center gap-1 text-[10px] text-slate-400"><Clock className="h-3 w-3" />{formatISTTime(n.createdAt)}</span>
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                      <div className="border-t border-slate-100 px-4 py-2 text-center">
                        <button onClick={() => { setIsBellOpen(false); navigate('/admin/support'); }} className="text-xs font-semibold text-teal-700 hover:text-teal-800">
                          Open Support Center
                        </button>
                      </div>
                    </section>
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center gap-2 border-l border-slate-200 pl-2 sm:pl-3">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-navy-800 text-xs font-semibold text-white">
                {(currentUser.ownerName || currentUser.name || 'A').charAt(0).toUpperCase()}
              </span>
              <div className="hidden sm:block">
                <p className="max-w-[140px] truncate text-xs font-semibold leading-tight text-slate-800">{currentUser.ownerName || currentUser.name || 'Admin'}</p>
                <p className="text-[10px] font-medium text-teal-700">{ROLE_LABELS[role] || 'Admin'}</p>
              </div>
              <button
                onClick={() => navigate('/admin/account/security')}
                title="Account Security (change password)"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-teal-50 hover:text-teal-700"
                aria-label="Account Security"
              >
                <KeyRound className="h-4 w-4" />
              </button>
              <button
                onClick={() => setIsLogoutModalOpen(true)}
                title="Logout"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                aria-label="Logout"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </div>
          </div>
        </header>

        <main className={PAGE_COLUMN + ' flex-1 space-y-5 py-3 sm:py-5 lg:py-6'}>
          <Outlet />
        </main>
      </div>

      {isLogoutModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-sm space-y-4 rounded-xl bg-white p-5 shadow-raised" role="dialog" aria-modal="true" aria-labelledby="logout-title">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-full bg-rose-50 text-rose-600">
                <LogOut className="h-4 w-4" />
              </span>
              <div>
                <h3 id="logout-title" className="text-base font-semibold text-slate-900">Log out?</h3>
                <p className="text-xs text-slate-500">VEDIXA Control Center</p>
              </div>
            </div>
            <p className="text-sm text-slate-600">Your session on this device will end.</p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setIsLogoutModalOpen(false)} className="h-9 rounded-lg px-3.5 text-sm font-semibold text-slate-700 ring-1 ring-inset ring-slate-300 hover:bg-slate-50">
                Cancel
              </button>
              <button onClick={handleConfirmLogout} className="h-9 rounded-lg bg-rose-600 px-3.5 text-sm font-semibold text-white hover:bg-rose-700">
                Log out
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

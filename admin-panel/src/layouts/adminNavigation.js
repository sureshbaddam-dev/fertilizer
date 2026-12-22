// Admin Panel navigation: one place for the sidebar groups, their pages and who may see them.
// Roles here only decide what is shown; the server checks every request (admin.routes.js, backup.routes.js).
import {
  LayoutDashboard,
  TrendingUp,
  FileBarChart,
  Store,
  Sparkles,
  WalletCards,
  IndianRupee,
  TicketPercent,
  CalendarClock,
  DatabaseBackup,
  ArrowLeftRight,
  LifeBuoy,
  Bell,
  Megaphone,
  BadgePercent,
  UserCog,
  History,
  Activity,
  ShieldCheck,
  Settings,
  KeyRound,
} from 'lucide-react';

export const ALL_ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin', 'support_admin'];
export const FINANCE_ROLES = ['super_admin', 'admin', 'finance_admin'];
export const CORE_ADMIN_ROLES = ['super_admin', 'admin'];

const normalizeRole = (role) => (typeof role === 'string' ? role.trim().toLowerCase() : '');

/**
 * `badge` names a live count supplied by the layout (e.g. unread support notifications).
 */
export const NAV_GROUPS = [
  {
    id: 'overview',
    title: 'Overview',
    items: [
      { label: 'Dashboard', path: '/admin/dashboard', icon: LayoutDashboard, roles: ALL_ADMIN_ROLES, exact: true },
      { label: 'Analytics', path: '/admin/analytics/visitors', icon: TrendingUp, roles: ALL_ADMIN_ROLES },
      { label: 'Reports', path: '/admin/reports', icon: FileBarChart, roles: ALL_ADMIN_ROLES },
    ],
  },
  {
    id: 'business',
    title: 'Business Management',
    items: [
      { label: 'Shops', path: '/admin/users', icon: Store, roles: ALL_ADMIN_ROLES },
      { label: 'Subscriptions', path: '/admin/subscriptions', icon: Sparkles, roles: FINANCE_ROLES },
      { label: 'Payments', path: '/admin/payments', icon: WalletCards, roles: FINANCE_ROLES },
      { label: 'Revenue', path: '/admin/revenue', icon: IndianRupee, roles: FINANCE_ROLES },
      { label: 'Coupons', path: '/admin/coupons', icon: TicketPercent, roles: FINANCE_ROLES },
      { label: 'Demo Requests', path: '/admin/demo-requests', icon: CalendarClock, roles: FINANCE_ROLES },
    ],
  },
  {
    id: 'data',
    title: 'Data Management',
    items: [
      { label: 'Backup & Recovery', path: '/admin/backups', icon: DatabaseBackup, roles: CORE_ADMIN_ROLES },
      { label: 'Shop Data Transfer', path: '/admin/data-transfer', icon: ArrowLeftRight, roles: ['super_admin'] },
    ],
  },
  {
    id: 'customers',
    title: 'Customer Operations',
    items: [
      { label: 'Support Center', path: '/admin/support', icon: LifeBuoy, roles: ALL_ADMIN_ROLES, badge: 'support' },
      { label: 'Notifications', path: '/admin/notifications', icon: Bell, roles: CORE_ADMIN_ROLES },
      { label: 'Announcements', path: '/admin/announcements', icon: Megaphone, roles: CORE_ADMIN_ROLES },
      { label: 'Advertisements', path: '/admin/advertisements', icon: BadgePercent, roles: CORE_ADMIN_ROLES },
    ],
  },
  {
    id: 'security',
    title: 'Security & System',
    items: [
      { label: 'Admins & Roles', path: '/admin/admins', icon: UserCog, roles: CORE_ADMIN_ROLES },
      { label: 'Admin Activity', path: '/admin/admin-activity', icon: Activity, roles: CORE_ADMIN_ROLES },
      { label: 'Audit Logs', path: '/admin/audit-logs', icon: History, roles: CORE_ADMIN_ROLES },
      { label: 'System Health', path: '/admin/system-health', icon: ShieldCheck, roles: CORE_ADMIN_ROLES },
      { label: 'Settings', path: '/admin/settings', icon: Settings, roles: CORE_ADMIN_ROLES },
      { label: 'Account Security', path: '/admin/account/security', icon: KeyRound, roles: ALL_ADMIN_ROLES },
    ],
  },
];

/** The groups and pages this role may see, in order; groups left empty are dropped. */
export const navigationFor = (role) => {
  const r = normalizeRole(role);
  return NAV_GROUPS
    .map((group) => ({ ...group, items: group.items.filter((item) => item.roles.includes(r)) }))
    .filter((group) => group.items.length > 0);
};

/** The built page a path belongs to (longest matching path), with its group, for the header breadcrumb. */
export const findNavItem = (pathname) => {
  let best = null;
  for (const group of NAV_GROUPS) {
    for (const item of group.items) {
      const isMatch = pathname === item.path || pathname.startsWith(`${item.path}/`);
      if (isMatch && (!best || item.path.length > best.item.path.length)) best = { group, item };
    }
  }
  return best;
};

export const SIDEBAR_COLLAPSED_KEY = 'vedixa.admin.sidebarCollapsed';

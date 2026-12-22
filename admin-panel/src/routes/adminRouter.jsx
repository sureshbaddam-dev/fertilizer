import React, { Suspense, lazy } from 'react';
import { createBrowserRouter, Navigate } from 'react-router-dom';
import AdminLayout from '../layouts/AdminLayout';
import AdminLoginPage from '../pages/Auth/AdminLoginPage';
import AdminProtectedRoute, { AdminRoleGuard } from './AdminProtectedRoute';
import AdminRouteErrorPage from '../pages/Error/AdminRouteErrorPage';
import AdminErrorBoundary from '../components/common/AdminErrorBoundary';

const ALL_ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin', 'support_admin'];
const FINANCE_ROLES = ['super_admin', 'admin', 'finance_admin'];
const CORE_ADMIN_ROLES = ['super_admin', 'admin'];

const AdminDashboardPage = lazy(() => import('../pages/Dashboard/AdminDashboardPage'));
const UsersListPage = lazy(() => import('../pages/Users/UsersListPage'));
const UserDetailsPage = lazy(() => import('../pages/Users/UserDetailsPage'));
const SubscriptionOverviewPage = lazy(() => import('../pages/Subscriptions/SubscriptionOverviewPage'));
const SubscriptionSettingsPage = lazy(() => import('../pages/Subscriptions/SubscriptionSettingsPage'));
const SubscriptionHistoryPage = lazy(() => import('../pages/Subscriptions/SubscriptionHistoryPage'));
const TransactionsPage = lazy(() => import('../pages/Payments/TransactionsPage'));
const RevenueAnalyticsPage = lazy(() => import('../pages/Payments/RevenueAnalyticsPage'));
const WebsiteAnalyticsPage = lazy(() => import('../pages/Analytics/WebsiteAnalyticsPage'));
const BackupsPage = lazy(() => import('../pages/Backups/BackupsPage'));
const AdminReportsPage = lazy(() => import('../pages/Reports/ReportsPage'));
const SendNotificationPage = lazy(() => import('../pages/Notifications/SendNotificationPage'));
const AdminSupportTicketsPage = lazy(() => import('../pages/Support/AdminSupportTicketsPage'));
const AdminsManagementPage = lazy(() => import('../pages/Admins/AdminsManagementPage'));
const AuditLogsPage = lazy(() => import('../pages/AuditLogs/AuditLogsPage'));
const SystemSettingsPage = lazy(() => import('../pages/Settings/SystemSettingsPage'));
const AccountSecurityPage = lazy(() => import('../pages/Account/AccountSecurityPage'));
const CouponsPage = lazy(() => import('../pages/Coupons/CouponsPage'));
const DemoRequestsPage = lazy(() => import('../pages/DemoRequests/DemoRequestsPage'));
const AdminActivityPage = lazy(() => import('../pages/AdminActivity/AdminActivityPage'));
const SystemHealthPage = lazy(() => import('../pages/SystemHealth/SystemHealthPage'));
const AnnouncementsPage = lazy(() => import('../pages/Announcements/AnnouncementsPage'));
const AdvertisementsPage = lazy(() => import('../pages/Advertisements/AdvertisementsPage'));
const DataTransferPage = lazy(() => import('../pages/DataTransfer/DataTransferPage'));

const AdminRouteFallback = () => (
  <div className="min-h-[60vh] flex items-center justify-center">
    <div className="w-8 h-8 border-2 border-[#07845B] border-t-transparent rounded-full animate-spin" />
  </div>
);

const wrapAdminRoute = (Component, isLazy = false, allowedRoles = null) => {
  const inner = isLazy ? (
    <Suspense fallback={<AdminRouteFallback />}>
      <Component />
    </Suspense>
  ) : (
    <Component />
  );

  return (
    <AdminErrorBoundary>
      {allowedRoles ? <AdminRoleGuard allowedRoles={allowedRoles}>{inner}</AdminRoleGuard> : inner}
    </AdminErrorBoundary>
  );
};

export const adminRouter = createBrowserRouter([
  {
    path: '/',
    element: wrapAdminRoute(AdminLoginPage),
    errorElement: <AdminRouteErrorPage />,
  },
  {
    path: '/login',
    element: wrapAdminRoute(AdminLoginPage),
    errorElement: <AdminRouteErrorPage />,
  },
  {
    path: '/admin/login',
    element: wrapAdminRoute(AdminLoginPage),
    errorElement: <AdminRouteErrorPage />,
  },
  {
    path: '/admin',
    element: (
      <AdminProtectedRoute>
        <AdminLayout />
      </AdminProtectedRoute>
    ),
    errorElement: <AdminRouteErrorPage />,
    children: [
      { index: true, element: <Navigate to="/admin/dashboard" replace /> },
      { path: 'dashboard', element: wrapAdminRoute(AdminDashboardPage, true, ALL_ADMIN_ROLES) },
      { path: 'users', element: wrapAdminRoute(UsersListPage, true, ALL_ADMIN_ROLES) },
      { path: 'users/:userId', element: wrapAdminRoute(UserDetailsPage, true, ALL_ADMIN_ROLES) },
      { path: 'subscriptions', element: wrapAdminRoute(SubscriptionOverviewPage, true, FINANCE_ROLES) },
      { path: 'subscriptions/settings', element: wrapAdminRoute(SubscriptionSettingsPage, true, FINANCE_ROLES) },
      { path: 'subscriptions/history', element: wrapAdminRoute(SubscriptionHistoryPage, true, FINANCE_ROLES) },
      { path: 'payments', element: wrapAdminRoute(TransactionsPage, true, FINANCE_ROLES) },
      { path: 'revenue', element: wrapAdminRoute(RevenueAnalyticsPage, true, FINANCE_ROLES) },
      { path: 'coupons', element: wrapAdminRoute(CouponsPage, true, FINANCE_ROLES) },
      { path: 'demo-requests', element: wrapAdminRoute(DemoRequestsPage, true, FINANCE_ROLES) },
      { path: 'analytics/visitors', element: wrapAdminRoute(WebsiteAnalyticsPage, true, ALL_ADMIN_ROLES) },
      { path: 'backups', element: wrapAdminRoute(BackupsPage, true, CORE_ADMIN_ROLES) },
      { path: 'reports', element: wrapAdminRoute(AdminReportsPage, true, ALL_ADMIN_ROLES) },
      { path: 'notifications', element: wrapAdminRoute(SendNotificationPage, true, CORE_ADMIN_ROLES) },
      { path: 'announcements', element: wrapAdminRoute(AnnouncementsPage, true, CORE_ADMIN_ROLES) },
      { path: 'advertisements', element: wrapAdminRoute(AdvertisementsPage, true, CORE_ADMIN_ROLES) },
      { path: 'data-transfer', element: wrapAdminRoute(DataTransferPage, true, ['super_admin']) },
      { path: 'support', element: wrapAdminRoute(AdminSupportTicketsPage, true, ALL_ADMIN_ROLES) },
      { path: 'admins', element: wrapAdminRoute(AdminsManagementPage, true, CORE_ADMIN_ROLES) },
      { path: 'audit-logs', element: wrapAdminRoute(AuditLogsPage, true, CORE_ADMIN_ROLES) },
      { path: 'admin-activity', element: wrapAdminRoute(AdminActivityPage, true, CORE_ADMIN_ROLES) },
      { path: 'system-health', element: wrapAdminRoute(SystemHealthPage, true, CORE_ADMIN_ROLES) },
      { path: 'settings', element: wrapAdminRoute(SystemSettingsPage, true, CORE_ADMIN_ROLES) },
      { path: 'account/security', element: wrapAdminRoute(AccountSecurityPage, true, ALL_ADMIN_ROLES) },
    ],
  },
  {
    path: '*',
    element: <AdminRouteErrorPage notFound />,
    errorElement: <AdminRouteErrorPage />,
  },
]);

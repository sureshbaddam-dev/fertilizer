import { createBrowserRouter, Navigate } from 'react-router-dom';
import { ProtectedRoute, PublicOnlyRoute } from './ProtectedRoute';
import SubscriptionGuard from '../components/common/SubscriptionGuard';
import AuthLayout from '../layouts/AuthLayout';
import MainLayout from '../layouts/MainLayout';
import RouteErrorPage from '../pages/error/RouteErrorPage';
import NotFoundPage from '../pages/error/NotFoundPage';
import LoginPage from '../pages/auth/LoginPage';
import {
  SignUpPage,
  HomePage,
  OtpVerificationPage,
  VerifyEmailPage,
  ForgotPasswordPage,
  ResetPasswordPage,
  ShopSetupPage,
  SettingsHubLayout,
  ShopDiscountPage,
  ShopProfilePage,
  UserProfilePage,
  MasterDataHubPage,
  TaxesGstPage,
  NotificationsPage,
  SecurityPage,
  PreferencesPage,
  LegalPoliciesPage,
  TermsAndConditionsPage,
  PrivacyPolicyPage,
  RefundCancellationPolicyPage,
  SuppliersPage,
  NewPurchasePage,
  ProductsPage,
  SupplierLedgerPage,
  BillsHistoryPage,
  InvoiceDetailsPage,
  EditInvoicePage,
  CustomerListPage,
  CustomerLedgerPage,
  GeneralCustomersPage,
  CustomerSelectionPage,
  InventoryPage,
  StockAdjustmentsPage,
  ReportsPage,
  SupportPage,
  FullScreenSubscriptionPage,
  LazyRouteElement,
} from './routePages';

const withSuspense = (Component) => <LazyRouteElement component={Component} />;

export const appRouter = createBrowserRouter([
  {
    path: '/terms-and-conditions',
    element: withSuspense(TermsAndConditionsPage),
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/legal/terms-and-conditions',
    element: <Navigate to="/terms-and-conditions" replace />,
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/privacy-policy',
    element: withSuspense(PrivacyPolicyPage),
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/legal/privacy-policy',
    element: <Navigate to="/privacy-policy" replace />,
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/refund-cancellation-policy',
    element: withSuspense(RefundCancellationPolicyPage),
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/legal/refund-cancellation-policy',
    element: <Navigate to="/refund-cancellation-policy" replace />,
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/subscription/plans',
    element: (
      <ProtectedRoute>
        {withSuspense(FullScreenSubscriptionPage)}
      </ProtectedRoute>
    ),
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/subscription',
    element: (
      <ProtectedRoute>
        {withSuspense(FullScreenSubscriptionPage)}
      </ProtectedRoute>
    ),
    errorElement: <RouteErrorPage />,
  },
  {
    // Full-screen Customer Selection (its own design, outside the main layout)
    path: '/select-customer',
    element: (
      <ProtectedRoute>
        {withSuspense(CustomerSelectionPage)}
      </ProtectedRoute>
    ),
    errorElement: <RouteErrorPage />,
  },
  {
    path: '/',
    element: <AuthLayout />,
    errorElement: <RouteErrorPage />,
    children: [
      {
        index: true,
        element: (
          <PublicOnlyRoute>
            {withSuspense(LoginPage)}
          </PublicOnlyRoute>
        ),
      },
      {
        path: 'login',
        element: (
          <PublicOnlyRoute>
            {withSuspense(LoginPage)}
          </PublicOnlyRoute>
        ),
      },
      {
        path: 'signup',
        element: (
          <PublicOnlyRoute>
            {withSuspense(SignUpPage)}
          </PublicOnlyRoute>
        ),
      },
      { path: 'verify-otp', element: withSuspense(OtpVerificationPage) },
      { path: 'verify-email', element: withSuspense(VerifyEmailPage) },
      { path: 'forgot-password', element: withSuspense(ForgotPasswordPage) },
      { path: 'reset-password', element: withSuspense(ResetPasswordPage) },
      {
        path: 'shop-setup',
        element: withSuspense(ShopSetupPage),
      },
    ],
  },
  {
    path: '/',
    element: (
      <ProtectedRoute>
        <MainLayout />
      </ProtectedRoute>
    ),
    errorElement: <RouteErrorPage />,
    children: [
      // UNRESTRICTED ROUTES (Always accessible to logged-in users)
      { path: 'dashboard', element: withSuspense(HomePage) },
      { path: 'support', element: withSuspense(SupportPage) },
      { path: 'subscription', element: withSuspense(FullScreenSubscriptionPage) },

      // PROTECTED PAID ERP MODULE ROUTES (Wrapped with SubscriptionGuard)
      {
        path: 'billing',
        element: <Navigate to="/dashboard" replace />,
      },
      // UNRESTRICTED MASTER DATA & CORE FEATURES (Accessible without subscription)
      { path: 'products', element: withSuspense(ProductsPage) },
      { path: 'customers', element: withSuspense(CustomerListPage) },
      { path: 'general-customers', element: withSuspense(GeneralCustomersPage) },
      { path: 'customers/general', element: withSuspense(GeneralCustomersPage) },
      { path: 'customers/ledger', element: withSuspense(CustomerLedgerPage) },
      { path: 'customers/:customerId/ledger', element: withSuspense(CustomerLedgerPage) },
      { path: 'inventory', element: withSuspense(InventoryPage) },
      { path: 'inventory/stock-adjustments', element: withSuspense(StockAdjustmentsPage) },
      { path: 'suppliers', element: withSuspense(SuppliersPage) },
      { path: 'suppliers/:supplierId/ledger', element: withSuspense(SupplierLedgerPage) },

      // PROTECTED FINANCIAL TRANSACTION ERP MODULES (Require Subscription)
      {
        path: 'stock-entry',
        element: (
          <SubscriptionGuard featureName="Purchases">
            {withSuspense(NewPurchasePage)}
          </SubscriptionGuard>
        ),
      },
      {
        path: 'purchases',
        element: (
          <SubscriptionGuard featureName="Purchases">
            {withSuspense(NewPurchasePage)}
          </SubscriptionGuard>
        ),
      },
      {
        path: 'purchases/new',
        element: (
          <SubscriptionGuard featureName="Purchases">
            {withSuspense(NewPurchasePage)}
          </SubscriptionGuard>
        ),
      },
      {
        path: 'purchases/ledger',
        element: (
          <SubscriptionGuard featureName="Purchases">
            {withSuspense(SupplierLedgerPage)}
          </SubscriptionGuard>
        ),
      },
      {
        path: 'purchases/ledger/:supplierId',
        element: (
          <SubscriptionGuard featureName="Purchases">
            {withSuspense(SupplierLedgerPage)}
          </SubscriptionGuard>
        ),
      },

      // Billing & Invoices (Financial Transactions)
      {
        path: 'invoices',
        element: (
          <SubscriptionGuard featureName="Billing & Invoices">
            {withSuspense(BillsHistoryPage)}
          </SubscriptionGuard>
        ),
      },
      {
        path: 'invoices/:invoiceId',
        element: (
          <SubscriptionGuard featureName="Billing & Invoices">
            {withSuspense(InvoiceDetailsPage)}
          </SubscriptionGuard>
        ),
      },
      {
        path: 'invoices/:invoiceId/edit',
        element: (
          <SubscriptionGuard featureName="Billing & Invoices">
            {withSuspense(EditInvoicePage)}
          </SubscriptionGuard>
        ),
      },
      {
        path: 'reports',
        element: (
          <SubscriptionGuard featureName="Reports">
            {withSuspense(ReportsPage)}
          </SubscriptionGuard>
        ),
      },

      // Redirect legacy /masters to unified /settings/master-data
      { path: 'masters/*', element: <Navigate to="/settings/master-data" replace /> },

      // Unified Settings Hub Routes (Unlocked for account management)
      {
        path: 'settings',
        element: withSuspense(SettingsHubLayout),
        errorElement: <RouteErrorPage compact={true} />,
        children: [
          { path: 'user-profile', element: withSuspense(UserProfilePage) },
          { path: 'shop-discount', element: withSuspense(ShopDiscountPage) },
          { path: 'shop', element: withSuspense(ShopProfilePage) },
          { path: 'shop-profile', element: <Navigate to="/settings/shop" replace /> },
          { path: 'master-data', element: withSuspense(MasterDataHubPage) },
          { path: 'users', element: <Navigate to="/settings" replace /> },
          { path: 'taxes', element: withSuspense(TaxesGstPage) },
          { path: 'printers', element: <Navigate to="/settings" replace /> },
          { path: 'notifications', element: withSuspense(NotificationsPage) },
          { path: 'backup', element: <Navigate to="/settings" replace /> },
          { path: 'security', element: withSuspense(SecurityPage) },
          { path: 'preferences', element: withSuspense(PreferencesPage) },
          { path: 'legal', element: withSuspense(LegalPoliciesPage) },
        ],
      },
    ],
  },
  // Catch-all 404 handler for unknown routes
  {
    path: '*',
    element: <NotFoundPage />,
    errorElement: <RouteErrorPage />,
  },
]);

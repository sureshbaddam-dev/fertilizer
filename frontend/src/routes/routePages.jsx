import { lazy, Suspense } from 'react';
import VedixaWorkspaceLoader from '../components/common/VedixaWorkspaceLoader';
import ErrorBoundary from '../components/common/ErrorBoundary';

export const SignUpPage = lazy(() => import('../pages/auth/SignUpPage'));
export const HomePage = lazy(() => import('../pages/dashboard/HomePage'));

export const OtpVerificationPage = lazy(() => import('../pages/auth/OtpVerificationPage'));
export const VerifyEmailPage = lazy(() => import('../pages/auth/VerifyEmailPage'));
export const ForgotPasswordPage = lazy(() => import('../pages/auth/ForgotPasswordPage'));
export const ResetPasswordPage = lazy(() => import('../pages/auth/ResetPasswordPage'));
export const ShopSetupPage = lazy(() => import('../pages/auth/ShopSetupPage'));

export const SettingsHubLayout = lazy(() => import('../pages/settings/SettingsHubLayout'));
export const ShopDiscountPage = lazy(() => import('../pages/settings/ShopDiscountPage'));
export const ShopProfilePage = lazy(() => import('../pages/settings/ShopProfilePage'));
export const UserProfilePage = lazy(() => import('../pages/settings/UserProfilePage'));
export const MasterDataHubPage = lazy(() => import('../pages/settings/MasterDataHubPage'));
export const TaxesGstPage = lazy(() => import('../pages/settings/TaxesGstPage'));
export const NotificationsPage = lazy(() => import('../pages/settings/NotificationsPage'));
export const SecurityPage = lazy(() => import('../pages/settings/SecurityPage'));
export const PreferencesPage = lazy(() => import('../pages/settings/PreferencesPage'));
export const LegalPoliciesPage = lazy(() => import('../pages/settings/LegalPoliciesPage'));

export const TermsAndConditionsPage = lazy(() => import('../pages/legal/TermsAndConditionsPage'));
export const PrivacyPolicyPage = lazy(() => import('../pages/legal/PrivacyPolicyPage'));
export const RefundCancellationPolicyPage = lazy(() => import('../pages/legal/RefundCancellationPolicyPage'));

export const SuppliersPage = lazy(() => import('../pages/masters/SuppliersPage'));
export const NewPurchasePage = lazy(() => import('../pages/purchases/NewPurchasePage'));
export const ProductsPage = lazy(() => import('../pages/products/ProductsPage'));
export const SupplierLedgerPage = lazy(() => import('../pages/purchases/SupplierLedgerPage'));
export const BillsHistoryPage = lazy(() => import('../pages/sales/BillsHistoryPage'));
export const InvoiceDetailsPage = lazy(() => import('../pages/sales/InvoiceDetailsPage'));
export const EditInvoicePage = lazy(() => import('../pages/sales/EditInvoicePage'));
export const CustomerListPage = lazy(() => import('../pages/customers/CustomerListPage'));
export const CustomerLedgerPage = lazy(() => import('../pages/customers/CustomerLedgerPage'));
export const GeneralCustomersPage = lazy(() => import('../pages/customers/GeneralCustomersPage'));
export const CustomerSelectionPage = lazy(() => import('../pages/customers/CustomerSelectionPage'));
export const InventoryPage = lazy(() => import('../pages/inventory/InventoryPage'));
export const StockAdjustmentsPage = lazy(() => import('../pages/inventory/StockAdjustmentsPage'));
export const ReportsPage = lazy(() => import('../pages/reports/ReportsPage'));
export const SupportPage = lazy(() => import('../pages/support/SupportPage'));
export const FullScreenSubscriptionPage = lazy(() => import('../pages/subscription/FullScreenSubscriptionPage'));

export function LazyRouteElement({ component: Component }) {
  return (
    <ErrorBoundary>
      <Suspense fallback={<VedixaWorkspaceLoader compact={true} message="Loading module..." subtext="" />}>
        <Component />
      </Suspense>
    </ErrorBoundary>
  );
}


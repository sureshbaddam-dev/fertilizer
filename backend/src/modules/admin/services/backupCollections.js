// What a backup holds. One list, used by full backups, shop backups and verification.
import { User } from '../../auth/user.model.js';
import { ShopSettings } from '../../settings/models/shopSettings.model.js';
import { ShopDiscount } from '../../settings/models/shopDiscount.model.js';
import { Brand } from '../../masters/models/brand.model.js';
import { Category } from '../../masters/models/category.model.js';
import { Company } from '../../masters/models/company.model.js';
import { Unit } from '../../masters/models/unit.model.js';
import { Customer } from '../../customers/models/customer.model.js';
import { CustomerPayment } from '../../customers/models/customerPayment.model.js';
import { Supplier } from '../../suppliers/models/supplier.model.js';
import { SupplierLedger } from '../../suppliers/models/supplierLedger.model.js';
import { Product } from '../../products/models/product.model.js';
import { ProductBatch } from '../../products/models/productBatch.model.js';
import { Purchase } from '../../purchases/models/purchase.model.js';
import { PurchaseItem } from '../../purchases/models/purchaseItem.model.js';
import { PurchaseReturn } from '../../purchases/models/purchaseReturn.model.js';
import { StockLedger } from '../../purchases/models/stockLedger.model.js';
import { SalesInvoice } from '../../sales/models/salesInvoice.model.js';
import { InvoiceCounter } from '../../sales/models/invoiceCounter.model.js';
import { SalesReturn } from '../../sales/models/salesReturn.model.js';
import { UserSubscription } from '../../subscription/userSubscription.model.js';
import { SubscriptionPlan } from '../../subscription/subscriptionPlan.model.js';
import { Coupon } from '../../subscription/coupon.model.js';
import { PaymentOrder } from '../../subscription/paymentOrder.model.js';
import { DemoRequest } from '../../subscription/demoRequest.model.js';
import { SupportTicket } from '../../support/supportTicket.model.js';
import { PushSubscription } from '../../notifications/models/pushSubscription.model.js';
import { SystemSetting } from '../models/systemSetting.model.js';
import { SubscriptionSettings } from '../models/subscriptionSettings.model.js';
import { SubscriptionHistory } from '../models/subscriptionHistory.model.js';
import { AdminAuditLog } from '../models/adminAuditLog.model.js';
import { AdminNotification } from '../models/adminNotification.model.js';
import { SupportNotification } from '../models/supportNotification.model.js';
import { VisitorAnalytics } from '../models/visitorAnalytics.model.js';
import { CouponRedemption } from '../../subscription/couponRedemption.model.js';
import { CouponUserUsage } from '../../subscription/couponUserUsage.model.js';
import { Announcement } from '../models/announcement.model.js';
import { AnnouncementRead } from '../models/announcementRead.model.js';
import { AdminLoginEvent } from '../models/adminLoginEvent.model.js';
import { DataTransfer } from '../models/dataTransfer.model.js';

/**
 * scope:
 *  - 'shop'     belongs to one shop (users by _id, everything else by userId); in shop backups too
 *  - 'platform' shared by all shops (plans, coupons, settings); full backups only
 *  - 'records'  admin records kept for history (audit logs, notifications, visitor counts); full backups only,
 *               not restored automatically
 * select: extra fields to read. Password hashes (shop sign-in and Admin Panel) are kept so a restored account
 * can sign in and comes back exactly as it was; they stay in the backup database and are removed from every
 * download. Session and refresh tokens and e-mail verification codes are never read, so a restore can never
 * bring an old session back.
 */
export const BACKUP_COLLECTIONS = [
  { name: 'users', label: 'Shop account', model: User, scope: 'shop', select: '+passwordHash +adminPasswordHash +adminEnvHashFingerprint' },
  { name: 'shopSettings', label: 'Shop settings', model: ShopSettings, scope: 'shop' },
  { name: 'shopDiscounts', label: 'Discount settings', model: ShopDiscount, scope: 'shop' },
  { name: 'brands', label: 'Brands', model: Brand, scope: 'shop' },
  { name: 'categories', label: 'Categories', model: Category, scope: 'shop' },
  { name: 'companies', label: 'Companies', model: Company, scope: 'shop' },
  { name: 'units', label: 'Units', model: Unit, scope: 'shop' },
  { name: 'customers', label: 'Customers', model: Customer, scope: 'shop' },
  { name: 'customerPayments', label: 'Customer payments', model: CustomerPayment, scope: 'shop' },
  { name: 'suppliers', label: 'Suppliers', model: Supplier, scope: 'shop' },
  { name: 'supplierLedgers', label: 'Supplier ledger', model: SupplierLedger, scope: 'shop' },
  { name: 'products', label: 'Products', model: Product, scope: 'shop' },
  { name: 'productBatches', label: 'Stock batches', model: ProductBatch, scope: 'shop' },
  { name: 'purchases', label: 'Purchases', model: Purchase, scope: 'shop' },
  { name: 'purchaseItems', label: 'Purchase items', model: PurchaseItem, scope: 'shop' },
  { name: 'purchaseReturns', label: 'Purchase returns', model: PurchaseReturn, scope: 'shop' },
  { name: 'stockLedgers', label: 'Stock ledger', model: StockLedger, scope: 'shop' },
  { name: 'salesInvoices', label: 'Sales invoices', model: SalesInvoice, scope: 'shop' },
  { name: 'salesReturns', label: 'Sales returns', model: SalesReturn, scope: 'shop' },
  { name: 'invoiceCounters', label: 'Number series', model: InvoiceCounter, scope: 'shop' },
  { name: 'userSubscriptions', label: 'Subscription', model: UserSubscription, scope: 'shop' },
  { name: 'subscriptionPlans', label: 'Subscription plans', model: SubscriptionPlan, scope: 'platform' },
  { name: 'subscriptionSettings', label: 'Subscription settings', model: SubscriptionSettings, scope: 'platform' },
  { name: 'subscriptionHistories', label: 'Subscription history', model: SubscriptionHistory, scope: 'shop' },
  { name: 'coupons', label: 'Coupons', model: Coupon, scope: 'platform' },
  { name: 'paymentOrders', label: 'Payments to VEDIXA', model: PaymentOrder, scope: 'shop' },
  { name: 'demoRequests', label: 'Demo requests', model: DemoRequest, scope: 'platform' },
  { name: 'supportTickets', label: 'Support tickets', model: SupportTicket, scope: 'shop' },
  { name: 'pushSubscriptions', label: 'Browser push registrations', model: PushSubscription, scope: 'shop' },
  { name: 'systemSettings', label: 'System settings', model: SystemSetting, scope: 'platform' },
  { name: 'adminAuditLogs', label: 'Admin audit log', model: AdminAuditLog, scope: 'records' },
  { name: 'adminNotifications', label: 'Admin notifications', model: AdminNotification, scope: 'records' },
  { name: 'supportNotifications', label: 'Support notifications', model: SupportNotification, scope: 'records' },
  { name: 'visitorAnalytics', label: 'Visitor analytics', model: VisitorAnalytics, scope: 'records' },
  { name: 'couponRedemptions', label: 'Coupon redemptions', model: CouponRedemption, scope: 'records' },
  { name: 'couponUserUsages', label: 'Coupon usage', model: CouponUserUsage, scope: 'records' },
  { name: 'announcements', label: 'Announcements', model: Announcement, scope: 'records' },
  { name: 'announcementReads', label: 'Announcement reads', model: AnnouncementRead, scope: 'records' },
  { name: 'adminLoginEvents', label: 'Admin sign-ins', model: AdminLoginEvent, scope: 'records' },
  { name: 'dataTransfers', label: 'Shop data transfers', model: DataTransfer, scope: 'records' },
];

/** Fields removed from every downloaded copy. */
export const DOWNLOAD_SECRET_FIELDS = [
  'passwordHash',
  'adminPasswordHash',
  'adminEnvHashFingerprint',
  'adminRefreshJtiHash',
  'currentRefreshToken',
  'emailVerificationToken',
];

/** The collections, with the filter that limits them to one shop (or everything). */
export const collectionsFor = (shopId = null) => BACKUP_COLLECTIONS
  .filter((c) => !shopId || c.scope === 'shop')
  .map((c) => ({
    ...c,
    filter: !shopId ? {} : { [c.name === 'users' ? '_id' : 'userId']: shopId },
  }));

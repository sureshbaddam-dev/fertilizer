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
  { name: 'users', model: User, scope: 'shop', select: '+passwordHash +adminPasswordHash +adminEnvHashFingerprint' },
  { name: 'shopSettings', model: ShopSettings, scope: 'shop' },
  { name: 'shopDiscounts', model: ShopDiscount, scope: 'shop' },
  { name: 'brands', model: Brand, scope: 'shop' },
  { name: 'categories', model: Category, scope: 'shop' },
  { name: 'companies', model: Company, scope: 'shop' },
  { name: 'units', model: Unit, scope: 'shop' },
  { name: 'customers', model: Customer, scope: 'shop' },
  { name: 'customerPayments', model: CustomerPayment, scope: 'shop' },
  { name: 'suppliers', model: Supplier, scope: 'shop' },
  { name: 'supplierLedgers', model: SupplierLedger, scope: 'shop' },
  { name: 'products', model: Product, scope: 'shop' },
  { name: 'productBatches', model: ProductBatch, scope: 'shop' },
  { name: 'purchases', model: Purchase, scope: 'shop' },
  { name: 'purchaseItems', model: PurchaseItem, scope: 'shop' },
  { name: 'purchaseReturns', model: PurchaseReturn, scope: 'shop' },
  { name: 'stockLedgers', model: StockLedger, scope: 'shop' },
  { name: 'salesInvoices', model: SalesInvoice, scope: 'shop' },
  { name: 'salesReturns', model: SalesReturn, scope: 'shop' },
  { name: 'invoiceCounters', model: InvoiceCounter, scope: 'shop' },
  { name: 'userSubscriptions', model: UserSubscription, scope: 'shop' },
  { name: 'subscriptionPlans', model: SubscriptionPlan, scope: 'platform' },
  { name: 'subscriptionSettings', model: SubscriptionSettings, scope: 'platform' },
  { name: 'subscriptionHistories', model: SubscriptionHistory, scope: 'shop' },
  { name: 'coupons', model: Coupon, scope: 'platform' },
  { name: 'paymentOrders', model: PaymentOrder, scope: 'shop' },
  { name: 'demoRequests', model: DemoRequest, scope: 'platform' },
  { name: 'supportTickets', model: SupportTicket, scope: 'shop' },
  { name: 'pushSubscriptions', model: PushSubscription, scope: 'shop' },
  { name: 'systemSettings', model: SystemSetting, scope: 'platform' },
  { name: 'adminAuditLogs', model: AdminAuditLog, scope: 'records' },
  { name: 'adminNotifications', model: AdminNotification, scope: 'records' },
  { name: 'supportNotifications', model: SupportNotification, scope: 'records' },
  { name: 'visitorAnalytics', model: VisitorAnalytics, scope: 'records' },
  { name: 'couponRedemptions', model: CouponRedemption, scope: 'records' },
  { name: 'couponUserUsages', model: CouponUserUsage, scope: 'records' },
  { name: 'announcements', model: Announcement, scope: 'records' },
  { name: 'announcementReads', model: AnnouncementRead, scope: 'records' },
  { name: 'adminLoginEvents', model: AdminLoginEvent, scope: 'records' },
  { name: 'dataTransfers', model: DataTransfer, scope: 'records' },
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

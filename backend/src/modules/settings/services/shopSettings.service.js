import { ShopSettings } from '../models/shopSettings.model.js';
import { User } from '../../auth/user.model.js';
import { logger } from '../../../config/logger.config.js';
import { deleteFromCloudinary } from '../../../utils/cloudinary.utils.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { getCachedShopSettings, invalidateShopSettingsCache } from '../../../utils/shopSettingsCache.utils.js';
import { THEMES, LANGUAGES, IDLE_SCREEN_SECONDS, IDLE_SCREEN_DEFAULT_SECONDS } from '../preferences.constants.js';

// Settings are read with lean(), which skips schema defaults: shops saved before the idle screen
// setting existed get its defaults here.
const withPreferenceDefaults = (settings) => ({
  idleScreenEnabled: true,
  idleScreenTimeoutSeconds: IDLE_SCREEN_DEFAULT_SECONDS,
  ...settings,
});

export const shopSettingsService = {
  async getSettings(userId) {
    if (!userId) {
      throw new Error('userId is required to retrieve shop settings');
    }
    const existing = await getCachedShopSettings(userId);
    if (existing) {
      return withPreferenceDefaults(existing);
    }
    const user = await User.findById(userId).select('ownerName mobile').lean().exec();
    return withPreferenceDefaults({
      userId,
      ownerName: user?.ownerName || '',
      mobile: user?.mobile || '',
    });
  },

  async updateSettings(userId, updateData) {
    if (!userId) {
      throw new Error('userId is required to update shop settings');
    }
    if (!updateData || typeof updateData !== 'object' || Array.isArray(updateData)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const ALLOWED_FIELDS = [
      'shopName', 'ownerName', 'mobile', 'alternateMobile', 'whatsappNumber', 'email',
      'address', 'village', 'mandal', 'district', 'state', 'pincode',
      'gstNumber', 'panNumber', 'fertilizerLicense', 'pesticideLicense', 'seedLicense',
      'logoUrl', 'signatureUrl', 'shopBannerUrl', 'ownerPhotoUrl',
      'invoicePrefix', 'paymentPrefix', 'ledgerPrefix', 'defaultPaymentMode',
      'isGstEnabled', 'gstType', 'defaultGst', 'defaultDiscount', 'taxInclusive', 'pricesIncludeGst', 'creditNoteDeadline',
      'invoiceNotes', 'termsAndConditions', 'footerText',
      'creditLimit', 'defaultCreditDays', 'outstandingReminderDays', 'currencySymbol', 'decimalPrecision',
      'shopWhatsappNumber', 'thankYouMessage', 'autoAttachPdf', 'autoIncludePayLink', 'autoIncludeQrCode',
      'invoiceWhatsappTemplate', 'ledgerWhatsappTemplate', 'outstandingReminderTemplate',
      'upiId', 'upiPayeeName', 'bankName', 'accountNumber', 'ifscCode', 'qrCodeUrl', 'isUpiEnabled',
      'showLogo', 'showSignature', 'showQr', 'showFooter', 'showHeader',
      'paperSize', 'margins', 'fontSize', 'fontFamily', 'primaryThemeColor',
      'lowStockAlertThreshold', 'expiryAlertDays', 'barcodeEnabled', 'defaultUnit', 'autoSkuGeneration',
      'theme', 'language', 'dateFormat', 'timeFormat', 'keyboardShortcuts', 'financialYear', 'currency', 'timeZone',
      'autoBackupEnabled', 'backupFrequency', 'notificationSettings', 'auditLogsEnabled', 'sessionTimeoutMinutes',
      'idleScreenEnabled', 'idleScreenTimeoutSeconds',
    ];

    const disallowed = Object.keys(updateData).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in shop settings update: ${disallowed.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    for (const key of ALLOWED_FIELDS) {
      if (updateData[key] !== undefined) {
        payload[key] = updateData[key];
      }
    }

    if (payload.gstType !== undefined && !['CGST_SGST', 'IGST'].includes(payload.gstType)) {
      throw new AppError("Invalid gstType. Must be 'CGST_SGST' or 'IGST'", HTTP_STATUS.BAD_REQUEST);
    }
    if (payload.defaultGst !== undefined) {
      const num = Number(payload.defaultGst);
      if (isNaN(num) || num < 0) throw new AppError('defaultGst must be a non-negative number', HTTP_STATUS.BAD_REQUEST);
      payload.defaultGst = num;
    }
    if (payload.creditNoteDeadline !== undefined) {
      // "MM-DD" (a real calendar day; 29 Feb allowed) or empty to turn the warning off. Only a warning: nothing is blocked.
      const value = typeof payload.creditNoteDeadline === 'string' ? payload.creditNoteDeadline.trim() : null;
      const match = value ? /^(\d{2})-(\d{2})$/.exec(value) : null;
      const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      const valid = value === '' || (match
        && Number(match[1]) >= 1 && Number(match[1]) <= 12
        && Number(match[2]) >= 1 && Number(match[2]) <= daysInMonth[Number(match[1]) - 1]);
      if (!valid) {
        throw new AppError('Credit note deadline must be a date as MM-DD (for example 11-30), or empty to turn the warning off', HTTP_STATUS.BAD_REQUEST);
      }
      payload.creditNoteDeadline = value;
    }
    if (payload.theme !== undefined && !THEMES.includes(payload.theme)) {
      throw new AppError(`Invalid theme. Must be one of: ${THEMES.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }
    if (payload.language !== undefined && !LANGUAGES.includes(payload.language)) {
      throw new AppError(`Invalid language. Must be one of: ${LANGUAGES.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }
    if (payload.idleScreenEnabled !== undefined && typeof payload.idleScreenEnabled !== 'boolean') {
      throw new AppError('idleScreenEnabled must be true or false', HTTP_STATUS.BAD_REQUEST);
    }
    if (payload.idleScreenTimeoutSeconds !== undefined) {
      const seconds = Number(payload.idleScreenTimeoutSeconds);
      if (!IDLE_SCREEN_SECONDS.includes(seconds)) {
        throw new AppError(`Idle screen timeout must be one of: ${IDLE_SCREEN_SECONDS.join(', ')} seconds`, HTTP_STATUS.BAD_REQUEST);
      }
      payload.idleScreenTimeoutSeconds = seconds;
    }
    if (payload.defaultDiscount !== undefined) {
      const num = Number(payload.defaultDiscount);
      if (isNaN(num) || num < 0) throw new AppError('defaultDiscount must be a non-negative number', HTTP_STATUS.BAD_REQUEST);
      payload.defaultDiscount = num;
    }

    if (Object.keys(payload).length === 0) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    const current = await ShopSettings.findOne({ userId }).exec();
    if (current) {
      if (payload.logoUrl && current.logoUrl && current.logoUrl !== payload.logoUrl && current.logoUrl.includes('res.cloudinary.com')) {
        deleteFromCloudinary(current.logoUrl).catch(() => {});
      }
      if (payload.ownerPhotoUrl && current.ownerPhotoUrl && current.ownerPhotoUrl !== payload.ownerPhotoUrl && current.ownerPhotoUrl.includes('res.cloudinary.com')) {
        deleteFromCloudinary(current.ownerPhotoUrl).catch(() => {});
      }
      if (payload.signatureUrl && current.signatureUrl && current.signatureUrl !== payload.signatureUrl && current.signatureUrl.includes('res.cloudinary.com')) {
        deleteFromCloudinary(current.signatureUrl).catch(() => {});
      }
    }

    const settings = await ShopSettings.findOneAndUpdate(
      { userId },
      { $set: payload },
      {
        returnDocument: 'after',
        upsert: true,
        setDefaultsOnInsert: true,
      }
    ).exec();

    await invalidateShopSettingsCache(userId);
    logger.info(`Updated user-scoped Shop Settings for user ${userId}`);
    return settings;
  },

  async resetSettings(userId) {
    if (!userId) {
      throw new Error('userId is required to reset shop settings');
    }
    await ShopSettings.deleteOne({ userId }).exec();
    const user = await User.findById(userId).exec();
    const settings = await ShopSettings.create({
      userId,
      ownerName: user?.ownerName || '',
      mobile: user?.mobile || '',
    });
    await invalidateShopSettingsCache(userId);
    logger.info(`Reset Shop Settings to default for user ${userId}`);
    return settings;
  },
};

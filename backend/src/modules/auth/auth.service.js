import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { User } from './user.model.js';
import { ShopSettings } from '../settings/models/shopSettings.model.js';
import { UserSubscription } from '../subscription/userSubscription.model.js';
import { SubscriptionHistory } from '../admin/models/subscriptionHistory.model.js';
import { getOrCreateSubscriptionSettings } from '../admin/services/admin.service.js';
import { redisService } from '../../services/redis.service.js';
import { emailService } from '../../services/email.service.js';
import { logger } from '../../config/logger.config.js';
import { AppError } from '../../utils/appError.js';
import { HTTP_STATUS } from '../../common/httpStatuses.js';
import { generateAccessToken, generateRefreshToken, verifyAccessToken, verifyRefreshToken } from '../../utils/jwt.utils.js';
import { sessionService } from './session.service.js';
import { CURRENT_TERMS_VERSION } from '../../constants/legal.constants.js';
import { maskEmail } from '../../utils/logMask.utils.js';

const OTP_EXPIRY_SECONDS = 300; // 5 minutes

export const authService = {
  normalizeIndianMobile(phone) {
    if (!phone) return '';
    let cleaned = phone.toString().trim().replace(/[\s\-()]/g, '');
    if (cleaned.startsWith('+91')) {
      cleaned = cleaned.substring(3);
    } else if (cleaned.startsWith('91') && cleaned.length === 12) {
      cleaned = cleaned.substring(2);
    } else if (cleaned.startsWith('0') && cleaned.length === 11) {
      cleaned = cleaned.substring(1);
    }
    if (/^[6-9]\d{9}$/.test(cleaned)) {
      return `+91${cleaned}`;
    }
    return cleaned;
  },

  async verifyGoogleToken(idToken) {
    if (!idToken || typeof idToken !== 'string') {
      throw new AppError('Google authentication token is required', HTTP_STATUS.BAD_REQUEST);
    }

    const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    const isPlaceholderClientId = !googleClientId || googleClientId.includes('placeholder') || googleClientId.includes('your_');
    if (isPlaceholderClientId) {
      throw new AppError('Google authentication is not configured on the server.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
    }

    const isEmailVerified = (val) => val === true || val === 'true';

    // 1. Primary Check: OAuth2Client verifyIdToken
    try {
      const client = new OAuth2Client(googleClientId);
      const ticket = await client.verifyIdToken({
        idToken,
        audience: googleClientId,
      });
      const payload = ticket.getPayload();

      if (payload && payload.sub && payload.email && isEmailVerified(payload.email_verified)) {
        return {
          sub: payload.sub,
          email: payload.email.toLowerCase().trim(),
          name: payload.name || payload.given_name || 'Google User',
          picture: payload.picture || '',
        };
      }
    } catch (_err) {
      // Continue to secondary verification
    }

    // 2. Secondary Check: Google tokeninfo API (ID Token)
    try {
      const fetchRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
      if (fetchRes.ok) {
        const payload = await fetchRes.json();
        const audMatches = payload.aud === googleClientId || payload.azp === googleClientId;
        if (payload && payload.sub && payload.email && audMatches && isEmailVerified(payload.email_verified)) {
          return {
            sub: payload.sub,
            email: payload.email.toLowerCase().trim(),
            name: payload.name || payload.given_name || 'Google User',
            picture: payload.picture || '',
          };
        }
      }
    } catch (_e) {
      // Continue
    }

    // 3. Tertiary Check: Google tokeninfo + userinfo API (Access Token)
    try {
      const tokenInfoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(idToken)}`);
      if (tokenInfoRes.ok) {
        const tokenInfo = await tokenInfoRes.json();
        const audMatches = tokenInfo.aud === googleClientId || tokenInfo.azp === googleClientId;
        if (audMatches) {
          const userinfoRes = await fetch(`https://www.googleapis.com/oauth2/v3/userinfo`, {
            headers: { Authorization: `Bearer ${idToken}` },
          });
          if (userinfoRes.ok) {
            const payload = await userinfoRes.json();
            if (payload && payload.sub && payload.email && isEmailVerified(payload.email_verified)) {
              return {
                sub: payload.sub,
                email: payload.email.toLowerCase().trim(),
                name: payload.name || payload.given_name || 'Google User',
                picture: payload.picture || '',
              };
            }
          }
        }
      }
    } catch (_e) {
      // Continue
    }

    throw new AppError('Google authentication failed. Invalid or expired Google credential.', HTTP_STATUS.UNAUTHORIZED);
  },

  async googleAuth({ idToken }, device = {}) {
    const verifiedGoogle = await this.verifyGoogleToken(idToken);
    const { sub, email, name, picture } = verifiedGoogle;
    const cleanEmail = email ? email.toLowerCase().trim() : '';

    logger.info(`[GoogleAuth] Processing Google authentication for email: ${maskEmail(cleanEmail)}, sub: ${sub}`);

    // 1. Check if user exists by googleId
    let user = await User.findOne({ googleId: sub });
    if (user) {
      logger.info(`[GoogleAuth] Found existing user by googleId. MongoDB _id: ${user._id}`);
      await User.findByIdAndUpdate(user._id, {
        $set: {
          emailVerified: true,
          ...(picture && !user.profilePicUrl ? { profilePicUrl: picture } : {}),
        },
      });
      user = await User.findById(user._id);
      return this._generateAuthResponse(user, true, device);
    }

    // 2. Check if user exists by email (case-insensitive) -> Account linking
    user = await User.findOne({ email: cleanEmail });
    if (user) {
      logger.info(`[GoogleAuth] Found existing user by email. MongoDB _id: ${user._id}`);
      await User.findByIdAndUpdate(user._id, {
        $set: {
          googleId: sub,
          emailVerified: true,
          ...(picture && !user.profilePicUrl ? { profilePicUrl: picture } : {}),
        },
      });
      user = await User.findById(user._id);
      return this._generateAuthResponse(user, true, device);
    }

    // 3. Unregistered new user -> Create User in MongoDB and issue tokens
    const pendingMobile = 'pending_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    user = await User.create({
      ownerName: name || 'Google User',
      email: cleanEmail,
      mobile: pendingMobile,
      googleId: sub,
      profilePicUrl: picture || '',
      emailVerified: true,
      isMobileVerified: false,
      isProfileComplete: false,
      role: 'owner',
      isActive: true,
      termsAccepted: true,
      termsAcceptedAt: new Date(),
    });

    logger.info(`[GoogleAuth] Created NEW user in MongoDB. _id: ${user._id}, email: ${maskEmail(user.email)}`);

    await this._provisionFreeTrialIfNew(user);

    return this._generateAuthResponse(user, false, device);
  },

  async completeGoogleSignup({ googleSessionToken, idToken, mobile, shopName, ownerName }, device = {}) {
    let googleData = null;

    if (googleSessionToken) {
      googleData = await redisService.get(`google_sess:${googleSessionToken}`);
    }

    if (!googleData && idToken) {
      googleData = await this.verifyGoogleToken(idToken);
    }

    if (!googleData || !googleData.email || !googleData.sub) {
      throw new AppError('Google authentication session expired. Please sign in with Google again.', HTTP_STATUS.BAD_REQUEST);
    }

    const { sub, email, name, picture } = googleData;

    // Validate Shop Name
    if (!shopName || typeof shopName !== 'string' || !shopName.trim()) {
      throw new AppError('Shop Name is mandatory', HTTP_STATUS.BAD_REQUEST);
    }

    // Validate and Normalize Mobile Number
    const normalizedMobile = this.normalizeIndianMobile(mobile);
    const tenDigitMobile = normalizedMobile.startsWith('+91') ? normalizedMobile.slice(3) : normalizedMobile;

    if (!/^\+91[6-9]\d{9}$/.test(normalizedMobile) && !/^[6-9]\d{9}$/.test(tenDigitMobile)) {
      throw new AppError('Please enter a valid 10-digit Indian mobile number', HTTP_STATUS.BAD_REQUEST);
    }

    // Enforce Uniqueness Check: Mobile Number
    const existingMobileUser = await User.findOne({
      mobile: { $in: [normalizedMobile, tenDigitMobile] },
    });
    if (existingMobileUser) {
      throw new AppError('This mobile number is already registered with another account.', HTTP_STATUS.CONFLICT);
    }

    // Enforce Uniqueness Check: Email
    const existingEmailUser = await User.findOne({ email: email.toLowerCase() });
    if (existingEmailUser) {
      await User.findByIdAndUpdate(existingEmailUser._id, { $set: { googleId: sub, emailVerified: true, isProfileComplete: true } });
      const updatedUser = await User.findById(existingEmailUser._id);
      if (googleSessionToken) await redisService.del(`google_sess:${googleSessionToken}`);
      return this._generateAuthResponse(updatedUser, true, device);
    }

    // Enforce Uniqueness Check: Google ID
    const existingGoogleUser = await User.findOne({ googleId: sub });
    if (existingGoogleUser) {
      if (googleSessionToken) await redisService.del(`google_sess:${googleSessionToken}`);
      return this._generateAuthResponse(existingGoogleUser, true, device);
    }

    // Create New User with emailVerified: true
    const finalOwnerName = (ownerName && ownerName.trim()) || name || 'Store Owner';
    const user = await User.create({
      ownerName: finalOwnerName,
      email: email.toLowerCase(),
      mobile: normalizedMobile,
      googleId: sub,
      profilePicUrl: picture || '',
      emailVerified: true,
      isMobileVerified: true,
      isProfileComplete: true,
      role: 'owner',
      isActive: true,
      termsAccepted: true,
      termsAcceptedAt: new Date(),
      termsVersion: CURRENT_TERMS_VERSION,
      legalAcceptance: {
        accepted: true,
        acceptedAt: new Date(),
        termsVersion: CURRENT_TERMS_VERSION,
      },
    });

    // Create Default ShopSettings Document
    try {
      await ShopSettings.create({
        userId: user._id,
        shopName: shopName.trim(),
        ownerName: user.ownerName,
        mobile: user.mobile,
        email: user.email,
      });
    } catch (_shopErr) {
      await ShopSettings.findOneAndUpdate(
        { userId: user._id },
        { $set: { shopName: shopName.trim(), ownerName: user.ownerName, mobile: user.mobile, email: user.email } },
        { upsert: true }
      );
    }

    // Clean up temporary session key
    if (googleSessionToken) {
      await redisService.del(`google_sess:${googleSessionToken}`);
    }

    const trialSub = await this._provisionFreeTrialIfNew(user);
    const authResp = await this._generateAuthResponse(user, false, device);
    return {
      ...authResp,
      trialStarted: Boolean(trialSub),
      subscription: trialSub || authResp.subscription,
    };
  },

  async _generateAndSendVerificationEmail(user) {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes TTL

    user.emailVerificationToken = tokenHash;
    user.emailVerificationExpires = expiresAt;
    await user.save();

    const appBaseUrl = process.env.APP_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:5173';
    const verifyUrl = `${appBaseUrl}/verify-email?token=${rawToken}`;

    await emailService.sendVerificationEmail(user.email, verifyUrl);

    return { rawToken, verifyUrl };
  },

  async initiateSignupOtp({ email, password, confirmPassword, termsAccepted }) {
    if (!email || typeof email !== 'string' || !email.trim()) {
      logger.warn('[Auth Service] Signup OTP failed: Missing email address');
      throw new AppError('Email address is required', HTTP_STATUS.BAD_REQUEST);
    }
    const cleanEmail = email.trim().toLowerCase();
    const maskedEmail = cleanEmail.replace(/(.{2})(.*)(?=@)/, (_m, p1, p2) => p1 + '*'.repeat(p2.length));

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      logger.warn(`[Auth Service] Signup OTP failed: Invalid email format for ${maskedEmail}`);
      throw new AppError('Please enter a valid email address', HTTP_STATUS.BAD_REQUEST);
    }

    const STRONG_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
    if (!password || typeof password !== 'string' || !STRONG_PASSWORD_REGEX.test(password)) {
      logger.warn(`[Auth Service] Signup OTP failed: Strong password validation failed for ${maskedEmail}`);
      throw new AppError(
        'Password must contain at least 8 characters, including uppercase, lowercase, number, and special character.',
        HTTP_STATUS.BAD_REQUEST
      );
    }

    if (password !== confirmPassword) {
      logger.warn(`[Auth Service] Signup OTP failed: Password mismatch for ${maskedEmail}`);
      throw new AppError('Password and Confirm Password do not match', HTTP_STATUS.BAD_REQUEST);
    }

    if (termsAccepted !== true && termsAccepted !== 'true') {
      logger.warn(`[Auth Service] Signup OTP failed: Terms not accepted for ${maskedEmail}`);
      throw new AppError(
        'Please accept the Terms & Conditions, Privacy Policy and Refund & Cancellation Policy to continue.',
        HTTP_STATUS.BAD_REQUEST
      );
    }

    logger.info(`[Auth Service] Input validation passed for ${maskedEmail}`);

    // 1. Check if email is already registered in User database
    const existingEmailUser = await User.findOne({ email: cleanEmail });
    if (existingEmailUser) {
      logger.warn(`[Auth Service] Duplicate user check: Account already exists for ${maskedEmail}`);
      throw new AppError('An account with this email address already exists. Please log in instead.', HTTP_STATUS.CONFLICT);
    }

    // Atomic cooldown lock to prevent abuse and race conditions
    const cooldownKey = `cooldown:signup:${cleanEmail}`;
    const acquired = await redisService.setNx(cooldownKey, { lockedAt: Date.now() }, 60);
    if (!acquired) {
      const lockData = await redisService.get(cooldownKey);
      const remainingSecs = lockData?.lockedAt ? Math.max(1, Math.ceil((lockData.lockedAt + 60000 - Date.now()) / 1000)) : 60;
      throw new AppError(`Please wait ${remainingSecs} seconds before requesting another OTP code.`, HTTP_STATUS.TOO_MANY_REQUESTS);
    }

    // DO NOT CREATE THE PERMANENT USER ACCOUNT BEFORE OTP VERIFICATION
    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');

    const pendingData = {
      email: cleanEmail,
      passwordHash,
      otpHash,
      termsAccepted: true,
      termsAcceptedAt: new Date(),
      termsVersion: CURRENT_TERMS_VERSION,
      expiresAt: Date.now() + OTP_EXPIRY_SECONDS * 1000, // 5 minutes
      attempts: 0,
      resendCooldown: Date.now() + 60 * 1000, // 60 seconds
    };

    try {
      await redisService.set(`otp:signup:${cleanEmail}`, pendingData, OTP_EXPIRY_SECONDS);
      logger.info(`[Auth Service] Stored pending OTP session state for ${maskedEmail}`);
    } catch (redisErr) {
      logger.error(`[Auth Service] Redis operation failed for ${maskedEmail}: ${redisErr.message}`);
    }

    logger.info(`[Signup OTP] Recipient: ${maskEmail(cleanEmail)}`);

    // Send OTP through Brevo API (params: { otp })
    try {
      await emailService.sendBrevoOtpEmail({
        toEmail: cleanEmail,
        toName: 'Valued User',
        otp: otpCode,
      });
      logger.info(`[Signup OTP] OTP email dispatched successfully to recipient: ${maskEmail(cleanEmail)}`);
    } catch (sendErr) {
      logger.error(`[Auth Service] Failed to send Brevo OTP email to ${maskedEmail}: ${sendErr.message}`);
      // Release cooldown lock and session on failure so user is not locked out
      await redisService.del(cooldownKey);
      await redisService.del(`otp:signup:${cleanEmail}`);
      const isDev = process.env.NODE_ENV === 'development' || !process.env.NODE_ENV;
      if (!isDev) {
        throw new AppError(
          `Unable to send verification OTP email: ${sendErr.message}. Please check your email address and try again.`,
          HTTP_STATUS.INTERNAL_SERVER_ERROR
        );
      }
    }

    return {
      message: 'Verification OTP sent to your email address. Please enter the 6-digit code to complete registration.',
      email: cleanEmail,
      resendCooldownSeconds: 60,
      expiresInSeconds: OTP_EXPIRY_SECONDS,
    };
  },

  async verifySignupOtp({ email, otp }, device = {}) {
    const cleanEmail = email ? email.trim().toLowerCase() : '';
    if (!cleanEmail || !otp) {
      throw new AppError('Email address and 6-digit OTP code are required', HTTP_STATUS.BAD_REQUEST);
    }

    const key = `otp:signup:${cleanEmail}`;
    const submittedHash = crypto.createHash('sha256').update(String(otp).trim()).digest('hex');

    // Truly atomic verification via Redis Lua script
    const result = await redisService.verifyOtpAttempt(key, submittedHash, 5);

    if (result.code === -1) {
      throw new AppError('Verification OTP code has expired or does not exist. Please request a new OTP.', HTTP_STATUS.BAD_REQUEST);
    }
    if (result.code === -2 || result.code === 0) {
      throw new AppError('Too many failed OTP attempts. Please request a new OTP code.', HTTP_STATUS.TOO_MANY_REQUESTS);
    }
    if (result.code === 2) {
      throw new AppError('Invalid OTP verification code. Please check the 6-digit code and try again.', HTTP_STATUS.BAD_REQUEST);
    }

    // OTP matched and was atomically deleted!
    const pendingData = result.session;
    if (!pendingData) {
      throw new AppError('Verification session invalid. Please request a new OTP.', HTTP_STATUS.BAD_REQUEST);
    }

    // CREATE PERMANENT USER ACCOUNT NOW (Pending Business Details Onboarding)
    let user;
    const tempMobile = `pending_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;
    try {
      user = await User.create({
        ownerName: 'Pending Setup',
        email: pendingData.email,
        mobile: tempMobile,
        passwordHash: pendingData.passwordHash,
        emailVerified: true,
        isMobileVerified: false,
        isProfileComplete: false,
        role: 'owner',
        isActive: true,
        termsAccepted: true,
        termsAcceptedAt: new Date(),
        termsVersion: CURRENT_TERMS_VERSION,
        legalAcceptance: {
          accepted: true,
          acceptedAt: new Date(),
          termsVersion: CURRENT_TERMS_VERSION,
        },
      });
    } catch (createErr) {
      if (createErr.code === 11000) {
        const existing = await User.findOne({ email: pendingData.email });
        if (existing) {
          return this._generateAuthResponse(existing, true, device);
        }
      }
      throw createErr;
    }

    // Provision 7-Day Free Trial immediately upon account creation
    await this._provisionFreeTrialIfNew(user);

    const response = await this._generateAuthResponse(user, false, device);
    return {
      ...response,
      message: 'Email verified successfully! Please complete your business details.',
    };
  },

  async resendSignupOtp({ email }) {
    if (!email || typeof email !== 'string' || !email.trim()) {
      throw new AppError('Email address is required', HTTP_STATUS.BAD_REQUEST);
    }
    const cleanEmail = email.trim().toLowerCase();

    const key = `otp:signup:${cleanEmail}`;
    const pendingData = await redisService.get(key);

    if (!pendingData) {
      throw new AppError('No pending signup found for this email address. Please sign up again.', HTTP_STATUS.NOT_FOUND);
    }

    // Atomic cooldown lock to prevent abuse and race conditions
    const cooldownKey = `cooldown:signup:${cleanEmail}`;
    const acquired = await redisService.setNx(cooldownKey, { lockedAt: Date.now() }, 60);
    if (!acquired) {
      const lockData = await redisService.get(cooldownKey);
      const remainingSecs = lockData?.lockedAt ? Math.max(1, Math.ceil((lockData.lockedAt + 60000 - Date.now()) / 1000)) : 60;
      throw new AppError(`Please wait ${remainingSecs} seconds before requesting another OTP code.`, HTTP_STATUS.TOO_MANY_REQUESTS);
    }

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');

    pendingData.otpHash = otpHash;
    pendingData.attempts = 0;
    pendingData.resendCooldown = Date.now() + 60 * 1000;
    pendingData.expiresAt = Date.now() + OTP_EXPIRY_SECONDS * 1000;

    await redisService.set(key, pendingData, OTP_EXPIRY_SECONDS);

    try {
      await emailService.sendBrevoOtpEmail({
        toEmail: cleanEmail,
        toName: pendingData.ownerName,
        otp: otpCode,
      });
    } catch (sendErr) {
      await redisService.del(cooldownKey);
      throw sendErr;
    }

    return {
      message: 'A new verification OTP code has been sent to your email address.',
      email: cleanEmail,
      resendCooldownSeconds: 60,
    };
  },

  async emailPasswordSignup(data) {
    return await this.initiateSignupOtp(data);
  },

  async verifyEmailToken(token) {
    if (!token || typeof token !== 'string') {
      throw new AppError('Verification token is missing or invalid', HTTP_STATUS.BAD_REQUEST);
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const user = await User.findOne({
      emailVerificationToken: tokenHash,
      emailVerificationExpires: { $gt: new Date() },
    });

    if (!user) {
      throw new AppError('Verification link is invalid or has expired. Please request a new verification link.', HTTP_STATUS.BAD_REQUEST);
    }

    user.emailVerified = true;
    user.emailVerificationToken = null;
    user.emailVerificationExpires = null;
    await user.save();

    return {
      verified: true,
      email: user.email,
      message: 'Email address verified successfully! You can now log in.',
    };
  },

  async resendVerificationEmail(email) {
    if (!email || typeof email !== 'string' || !email.trim()) {
      throw new AppError('Email address is required', HTTP_STATUS.BAD_REQUEST);
    }
    const cleanEmail = email.trim().toLowerCase();

    const user = await User.findOne({ email: cleanEmail });
    if (!user) {
      throw new AppError('Account not found with this email address.', HTTP_STATUS.NOT_FOUND);
    }

    if (user.emailVerified) {
      return { message: 'Your email address is already verified. Please sign in.' };
    }

    try {
      await this._generateAndSendVerificationEmail(user);
    } catch (err) {
      logger.error(`[Auth Service] Resend verification email failed for ${maskEmail(cleanEmail)}: ${err.message}`);
      throw new AppError(
        `Failed to send verification email: ${err.message}. Please configure valid SMTP_USER and SMTP_PASSWORD in backend/.env.`,
        HTTP_STATUS.INTERNAL_SERVER_ERROR
      );
    }

    return {
      message: 'A new verification email has been sent. Please check your inbox.',
      email: cleanEmail,
    };
  },

  async _provisionFreeTrialIfNew(user) {
    if (!user || !user._id) return null;

    // Check if subscription record already exists for this user (prevent duplicate/re-grant)
    const existingSub = await UserSubscription.findOne({ userId: user._id });
    if (existingSub) {
      return existingSub;
    }

    // Single persistent Source of Truth from MongoDB SubscriptionSettings
    const subSettings = await getOrCreateSubscriptionSettings();
    const isDemoAvailable = subSettings?.demoSettings?.isDemoAvailable ?? true;

    // If Free Trial Availability is turned OFF by admin, do NOT create automatic trial for new registrations
    if (!isDemoAvailable) {
      logger.info(`[FreeTrial] Automatic trial creation skipped for user ${user._id} because Free Trial Availability is OFF in SubscriptionSettings.`);
      return null;
    }

    const demoDays = Math.max(1, parseInt(subSettings?.demoSettings?.defaultDemoDays, 10) || 7);

    // Permanent Source of Truth: exact timestamp when user signed up / account was created
    const trialStartedAt = user.createdAt ? new Date(user.createdAt) : new Date();
    const trialExpiresAt = new Date(trialStartedAt.getTime() + demoDays * 24 * 60 * 60 * 1000);

    const planTitle = `Fertilizer ERP (${demoDays}-Day Trial)`;
    const durationLabel = `${demoDays} Days Free Trial`;

    const sub = await UserSubscription.create({
      userId: user._id,
      subscriptionType: 'SYSTEM_TRIAL',
      planCode: 'FERTILIZER_ERP',
      planName: planTitle,
      status: 'ACTIVE',
      subscriptionStatus: 'TRIAL_ACTIVE',
      startDate: trialStartedAt,
      expiryDate: trialExpiresAt,
      trialStartedAt,
      trialExpiresAt,
      amountPaid: 0,
      paymentStatus: 'DEMO',
      couponCode: 'DEMO',
      activationType: 'ONLINE_PAYMENT',
      discountTokensTotal: 5,
      discountTokensRemaining: 5,
    });

    try {
      await redisService.del(`cache:sub:${user._id}`);
    } catch (_cacheErr) {
      // safe fallback
    }

    try {
      await SubscriptionHistory.create({
        userId: user._id,
        userName: user.ownerName || 'Store Owner',
        userMobile: user.mobile || '',
        planCode: 'FERTILIZER_ERP',
        planName: planTitle,
        durationLabel,
        durationDays: demoDays,
        startDate: trialStartedAt,
        expiryDate: trialExpiresAt,
        amountPaid: 0,
        source: 'DEMO',
        paymentStatus: 'DEMO',
      });
    } catch (histErr) {
      logger.warn(`Failed to create SubscriptionHistory for trial user ${user._id}: ${histErr.message}`);
    }

    return sub;
  },

  // device: { client, userAgent } of the signing-in device, and sessionId when the device is already signed
  // in (onboarding): then that session gets new tokens instead of a second session being started.
  async _generateAuthResponse(user, isExisting = false, device = {}) {
    logger.info(`[_generateAuthResponse] Signing accessToken for user._id: ${user._id}, email: ${maskEmail(user.email)}, isActive: ${user.isActive}`);
    const session = (device.sessionId && await sessionService.reissue(device.sessionId, user._id))
      || await sessionService.create(user._id, device);
    const accessToken = generateAccessToken(user._id, user.role, session.sid);
    const refreshToken = generateRefreshToken(user._id, session);

    let shopName = '';
    try {
      const shopSettings = await ShopSettings.findOne({ userId: user._id });
      if (shopSettings && shopSettings.shopName) {
        shopName = shopSettings.shopName;
      }
    } catch (_e) {
      logger.debug(`Could not fetch shopSettings for auth response: ${_e?.message}`);
    }

    let subscription = null;
    try {
      const { subscriptionService } = await import('../subscription/subscription.service.js');
      const subEval = await subscriptionService.getUserSubscription(user._id);
      subscription = subEval?.subscription || subEval;
    } catch (_subErr) {
      logger.warn(`Failed to evaluate subscription during auth response: ${_subErr.message}`);
    }

    const isProfileComplete = Boolean(
      user.isProfileComplete ||
      (user.ownerName &&
        user.ownerName !== 'Pending Setup' &&
        user.mobile &&
        !user.mobile.startsWith('pending_'))
    );

    return {
      isProfileComplete,
      isExisting,
      user: {
        id: user._id,
        _id: user._id,
        ownerName: user.ownerName,
        email: user.email,
        mobile: user.mobile,
        role: user.role,
        profilePicUrl: user.profilePicUrl || '',
        profileImage: user.profilePicUrl || '',
        isProfileComplete,
        shopName,
      },
      subscription,
      accessToken,
      refreshToken,
    };
  },

  async checkEmailAvailability(email) {
    if (!email || typeof email !== 'string' || !email.trim()) {
      throw new AppError('Email address is required', HTTP_STATUS.BAD_REQUEST);
    }
    const cleanEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new AppError('Please enter a valid email address', HTTP_STATUS.BAD_REQUEST);
    }
    const existing = await User.findOne({ email: cleanEmail }).select('_id').lean();
    if (existing) {
      return { available: false, exists: true, email: cleanEmail };
    }
    return { available: true, exists: false, email: cleanEmail };
  },

  async completeOnboarding(userId, onboardingData, device = {}) {
    const { ownerName, mobile, shopName, address, gstNumber, city, state, pincode } = onboardingData || {};

    if (!userId) {
      throw new AppError('User authentication required', HTTP_STATUS.UNAUTHORIZED);
    }

    const cleanName = ownerName ? ownerName.trim() : '';
    const cleanMobile = mobile ? this.normalizeIndianMobile(mobile) : '';
    const tenDigitMobile = cleanMobile.startsWith('+91') ? cleanMobile.slice(3) : cleanMobile;

    if (!cleanName) {
      throw new AppError('Name is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!/^\+91[6-9]\d{9}$/.test(cleanMobile) && !/^[6-9]\d{9}$/.test(tenDigitMobile)) {
      throw new AppError('Please enter a valid 10-digit Indian mobile number', HTTP_STATUS.BAD_REQUEST);
    }

    const cleanGst = gstNumber ? gstNumber.trim().toUpperCase() : '';
    if (cleanGst && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(cleanGst)) {
      throw new AppError('Please enter a valid 15-character GSTIN number (e.g. 36AAAAA0000A1Z5)', HTTP_STATUS.BAD_REQUEST);
    }

    // Once setup is complete, this endpoint must not become a way around the profile rule that the login
    // mobile number cannot be changed (and it would also mark the new number verified without an OTP).
    // Repeating the same setup, e.g. a retried request, stays allowed.
    const currentUser = await User.findById(userId).select('isProfileComplete mobile').lean();
    if (!currentUser) {
      throw new AppError('User account not found', HTTP_STATUS.NOT_FOUND);
    }
    if (currentUser.isProfileComplete && ![cleanMobile, tenDigitMobile].includes(String(currentUser.mobile || ''))) {
      throw new AppError('Shop setup is already complete. The login mobile number cannot be changed here.', HTTP_STATUS.BAD_REQUEST);
    }

    const existingMobileUser = await User.findOne({
      _id: { $ne: userId },
      mobile: { $in: [cleanMobile, tenDigitMobile] },
    });
    if (existingMobileUser) {
      throw new AppError('This mobile number is already registered with another account.', HTTP_STATUS.CONFLICT);
    }

    const user = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          ownerName: cleanName,
          mobile: cleanMobile,
          isMobileVerified: true,
          isProfileComplete: true,
        },
      },
      { returnDocument: 'after' }
    );

    if (!user) {
      throw new AppError('User account not found', HTTP_STATUS.NOT_FOUND);
    }

    const cleanShopName = shopName ? shopName.trim() : '';
    const cleanAddress = address ? address.trim() : '';

    await ShopSettings.findOneAndUpdate(
      { userId: user._id },
      {
        $set: {
          userId: user._id,
          shopName: cleanShopName,
          ownerName: cleanName,
          mobile: cleanMobile,
          email: user.email,
          address: cleanAddress,
          gstNumber: cleanGst,
          ...(city && city.trim() ? { district: city.trim() } : {}),
          ...(state && state.trim() ? { state: state.trim() } : {}),
          ...(pincode && pincode.trim() ? { pincode: pincode.trim() } : {}),
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    const trialSub = await this._provisionFreeTrialIfNew(user);
    const authResp = await this._generateAuthResponse(user, true, device);
    return {
      ...authResp,
      trialStarted: Boolean(trialSub),
      subscription: trialSub || authResp.subscription,
    };
  },

  async login({ mobile, email, password }, device = {}) {
    let identifier = email || mobile;
    if (!identifier || typeof identifier !== 'string' || !identifier.trim()) {
      throw new AppError('Email or Mobile number is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!password || typeof password !== 'string') {
      throw new AppError('Password is required', HTTP_STATUS.BAD_REQUEST);
    }

    identifier = identifier.trim();
    let user = null;

    if (identifier.includes('@')) {
      user = await User.findOne({ email: identifier.toLowerCase() }).select('+passwordHash');
    } else {
      const normalizedMobile = this.normalizeIndianMobile(identifier);
      user = await User.findOne({ mobile: normalizedMobile }).select('+passwordHash');
      if (!user) {
        user = await User.findOne({ mobile: identifier }).select('+passwordHash');
      }
    }

    if (!user) {
      throw new AppError('Invalid email or password', HTTP_STATUS.UNAUTHORIZED);
    }

    if (user.isActive === false) {
      throw new AppError('Your account has been deactivated. Please contact support.', HTTP_STATUS.FORBIDDEN);
    }

    // Email verification check for email/password users
    if (user.email && !user.emailVerified && !user.googleId) {
      throw new AppError('Please verify your email address before signing in.', HTTP_STATUS.FORBIDDEN);
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      throw new AppError('Invalid email or password', HTTP_STATUS.UNAUTHORIZED);
    }

    return this._generateAuthResponse(user, true, device);
  },

  async refreshToken(providedToken, device = {}) {
    if (!providedToken) {
      throw new AppError('Refresh token required. Please log in.', HTTP_STATUS.UNAUTHORIZED);
    }

    let decoded;
    try {
      decoded = verifyRefreshToken(providedToken);
    } catch (_err) {
      throw new AppError('Invalid or expired refresh token. Please log in again.', HTTP_STATUS.UNAUTHORIZED);
    }

    const userId = decoded.id;
    const user = await User.findById(userId);
    if (!user || user.isActive === false) {
      throw new AppError('User belonging to this session no longer exists or is inactive.', HTTP_STATUS.UNAUTHORIZED);
    }
    const refused = () => new AppError('Refresh token has been revoked or expired. Please log in again.', HTTP_STATUS.UNAUTHORIZED);

    let session;
    if (decoded.sid) {
      // One device's session. A token that is not its current one ends that session (reuse), nothing else.
      const rotated = await sessionService.rotate(decoded.sid, user._id, decoded.jti);
      if (!rotated.ok) throw refused();
      session = { sid: decoded.sid, jti: rotated.jti };
    } else {
      // A refresh token from before multi-device sessions (7-day migration window)
      if (!(await sessionService.legacyAccepted())) {
        await sessionService.forgetLegacyToken(user._id);
        throw refused();
      }
      session = await sessionService.convertLegacy(user._id, providedToken, device);
      if (!session) {
        await sessionService.rejectLegacyReuse(user._id);
        throw refused();
      }
    }

    // New access token and refresh token for this device; the session's 7-day window starts again
    const newAccessToken = generateAccessToken(user._id, user.role, session.sid);
    const newRefreshToken = generateRefreshToken(user._id, session);

    return {
      user: {
        id: user._id,
        _id: user._id,
        ownerName: user.ownerName,
        mobile: user.mobile,
        role: user.role,
      },
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    };
  },

  // Signs out this device only: the session named by its refresh token (or, without one, by its access
  // token) ends. Other devices stay signed in. Tokens that do not verify are ignored.
  async logout({ refreshTokens = [], accessTokens = [] } = {}) {
    const firstValid = (tokens, verify) => {
      for (const token of tokens) {
        if (!token) continue;
        try { return { token, claims: verify(token) }; } catch (_err) { /* not this kind of token */ }
      }
      return null;
    };
    const refresh = firstValid(refreshTokens, verifyRefreshToken);
    if (refresh?.claims.sid) {
      await sessionService.revoke(refresh.claims.sid, refresh.claims.id, 'logout');
      return true;
    }
    if (refresh) await sessionService.signOutLegacy(refresh.claims.id, refresh.token);
    const access = firstValid(accessTokens, verifyAccessToken);
    if (access?.claims.sid) await sessionService.revoke(access.claims.sid, access.claims.id, 'logout');
    return true;
  },

  // "Log out of all devices": every session of the shop ends, and access tokens without a session id
  // issued until now stop working.
  async logoutAll(userId) {
    await sessionService.revokeAll(userId, 'logout-all');
    await User.updateOne({ _id: userId }, { $set: { sessionsRevokedAt: new Date() } });
    return { message: 'Signed out on all devices.' };
  },

  async forgotPassword({ mobile }) {
    if (!mobile || (typeof mobile !== 'string' && typeof mobile !== 'number')) {
      throw new AppError('Mobile number is required', HTTP_STATUS.BAD_REQUEST);
    }

    let tenDigitMobile = mobile.toString().trim().replace(/[\s\-()]/g, '');
    if (tenDigitMobile.startsWith('+91')) tenDigitMobile = tenDigitMobile.substring(3);
    else if (tenDigitMobile.startsWith('91') && tenDigitMobile.length === 12) tenDigitMobile = tenDigitMobile.substring(2);
    else if (tenDigitMobile.startsWith('0') && tenDigitMobile.length === 11) tenDigitMobile = tenDigitMobile.substring(1);

    if (!/^[6-9]\d{9}$/.test(tenDigitMobile)) {
      throw new AppError('Please enter a valid 10-digit Indian mobile number', HTTP_STATUS.BAD_REQUEST);
    }

    // Atomic cooldown check to prevent abuse and race conditions
    const cooldownKey = `cooldown:forgot:${tenDigitMobile}`;
    const acquired = await redisService.setNx(cooldownKey, { lockedAt: Date.now() }, 60);
    if (!acquired) {
      const lockData = await redisService.get(cooldownKey);
      const remainingSecs = lockData?.lockedAt ? Math.max(1, Math.ceil((lockData.lockedAt + 60000 - Date.now()) / 1000)) : 60;
      throw new AppError(`Please wait ${remainingSecs} seconds before requesting another OTP code.`, HTTP_STATUS.TOO_MANY_REQUESTS);
    }

    const normalizedMobile = `+91${tenDigitMobile}`;
    const user = await User.findOne({ mobile: { $in: [normalizedMobile, tenDigitMobile] } });

    // Defense against Account Enumeration: Return the same generic response if user not found or has no email
    const GENERIC_RESPONSE = {
      message: 'If an account exists with these details, an OTP has been sent to its registered email.',
      resendCooldownSeconds: 60,
      expiresInSeconds: OTP_EXPIRY_SECONDS,
    };

    if (!user || !user.email) {
      // Release cooldown lock so unregistered number does not block future registration
      await redisService.del(cooldownKey);
      return GENERIC_RESPONSE;
    }

    const redisKey = `otp:forgot:${tenDigitMobile}`;
    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');

    const forgotSession = {
      mobile: tenDigitMobile,
      userId: user._id.toString(),
      email: user.email,
      otpHash,
      attempts: 0,
      resendCooldown: Date.now() + 60 * 1000,
      expiresAt: Date.now() + OTP_EXPIRY_SECONDS * 1000,
    };

    await redisService.set(redisKey, forgotSession, OTP_EXPIRY_SECONDS);

    // Send OTP via Brevo to user's registered email in background to eliminate timing discrepancy
    emailService
      .sendPasswordResetOtpEmail({
        toEmail: user.email,
        toName: user.ownerName || 'Valued User',
        otp: otpCode,
      })
      .catch(async (emailErr) => {
        logger.error(`[Forgot Password] Failed to dispatch OTP to registered email: ${emailErr.message}`);
        await redisService.del(cooldownKey);
        await redisService.del(redisKey);
      });

    return GENERIC_RESPONSE;
  },

  async verifyForgotOtp({ mobile, otp }) {
    if (!mobile || !otp) {
      throw new AppError('Mobile number and 6-digit OTP code are required', HTTP_STATUS.BAD_REQUEST);
    }

    let tenDigitMobile = mobile.toString().trim().replace(/[\s\-()]/g, '');
    if (tenDigitMobile.startsWith('+91')) tenDigitMobile = tenDigitMobile.substring(3);
    else if (tenDigitMobile.startsWith('91') && tenDigitMobile.length === 12) tenDigitMobile = tenDigitMobile.substring(2);
    else if (tenDigitMobile.startsWith('0') && tenDigitMobile.length === 11) tenDigitMobile = tenDigitMobile.substring(1);

    const redisKey = `otp:forgot:${tenDigitMobile}`;
    const submittedHash = crypto.createHash('sha256').update(String(otp).trim()).digest('hex');

    // Truly atomic verification via Redis Lua script
    const result = await redisService.verifyOtpAttempt(redisKey, submittedHash, 5);

    if (result.code === -1) {
      throw new AppError('OTP has expired or does not exist. Please request a new OTP.', HTTP_STATUS.BAD_REQUEST);
    }
    if (result.code === -2 || result.code === 0) {
      throw new AppError('Too many failed OTP attempts. Please request a new OTP code.', HTTP_STATUS.TOO_MANY_REQUESTS);
    }
    if (result.code === 2) {
      throw new AppError('Invalid OTP verification code. Please check the 6-digit code and try again.', HTTP_STATUS.BAD_REQUEST);
    }

    const storedOtpData = result.session;
    if (!storedOtpData) {
      throw new AppError('Verification session invalid. Please request a new OTP.', HTTP_STATUS.BAD_REQUEST);
    }

    // Issue cryptographically random single-use reset token
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
    const resetKey = `reset_token:${resetTokenHash}`;

    await redisService.set(
      resetKey,
      {
        userId: storedOtpData.userId,
        mobile: tenDigitMobile,
      },
      OTP_EXPIRY_SECONDS // 5 minutes TTL
    );

    return {
      verified: true,
      resetToken,
      message: 'OTP verified successfully.',
    };
  },

  async resetPassword({ resetToken, newPassword, confirmPassword }) {
    if (!resetToken || typeof resetToken !== 'string' || !resetToken.trim()) {
      throw new AppError('Password reset token is required.', HTTP_STATUS.BAD_REQUEST);
    }

    const STRONG_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
    if (!newPassword || typeof newPassword !== 'string' || !STRONG_PASSWORD_REGEX.test(newPassword)) {
      throw new AppError(
        'Password must contain at least 8 characters, including uppercase, lowercase, number, and special character.',
        HTTP_STATUS.BAD_REQUEST
      );
    }

    if (confirmPassword && confirmPassword !== newPassword) {
      throw new AppError('Passwords do not match', HTTP_STATUS.BAD_REQUEST);
    }

    // Atomic single-use reset token consumption via GETDEL / Lua
    const tokenHash = crypto.createHash('sha256').update(resetToken.trim()).digest('hex');
    const resetKey = `reset_token:${tokenHash}`;
    const tokenData = await redisService.getDel(resetKey);

    if (!tokenData || !tokenData.userId) {
      throw new AppError('Invalid or expired password reset token.', HTTP_STATUS.BAD_REQUEST);
    }

    const targetUserId = tokenData.userId;
    const user = await User.findById(targetUserId);
    if (!user) {
      throw new AppError('User account not found', HTTP_STATUS.NOT_FOUND);
    }

    // Hash new password and record passwordChangedAt timestamp
    const salt = await bcrypt.genSalt(10);
    user.passwordHash = await bcrypt.hash(newPassword, salt);
    user.passwordChangedAt = new Date(Date.now() - 1000); // 1 second in past to prevent clock skew against new tokens
    await user.save();

    // Invalidate existing sessions and refresh tokens
    await sessionService.revokeAll(user._id, 'password');

    return { message: 'Password updated successfully. Please login with your new password.' };
  },

  // Signed-in password change. The current password must be correct. Every
  // session, including this one, ends because passwordChangedAt moves forward.
  async changePassword(userId, { currentPassword, newPassword, confirmPassword } = {}) {
    if (!currentPassword || typeof currentPassword !== 'string') {
      throw new AppError('Please enter your current password.', HTTP_STATUS.BAD_REQUEST);
    }
    const STRONG_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
    if (!newPassword || typeof newPassword !== 'string' || !STRONG_PASSWORD_REGEX.test(newPassword)) {
      throw new AppError(
        'Password must contain at least 8 characters, including uppercase, lowercase, number, and special character.',
        HTTP_STATUS.BAD_REQUEST
      );
    }
    if (confirmPassword !== undefined && confirmPassword !== newPassword) {
      throw new AppError('Passwords do not match', HTTP_STATUS.BAD_REQUEST);
    }

    const user = await User.findById(userId).select('+passwordHash');
    if (!user) {
      throw new AppError('User account not found', HTTP_STATUS.NOT_FOUND);
    }
    if (!user.passwordHash) {
      throw new AppError("This account has no password yet. Use 'Forgot password' on the login page to set one.", HTTP_STATUS.BAD_REQUEST);
    }
    // 400, not 401: a wrong current password must not end the session.
    if (!(await user.comparePassword(currentPassword))) {
      throw new AppError('Current password is incorrect.', HTTP_STATUS.BAD_REQUEST);
    }
    if (await user.comparePassword(newPassword)) {
      throw new AppError('New password must be different from the current password.', HTTP_STATUS.BAD_REQUEST);
    }

    const salt = await bcrypt.genSalt(10);
    user.passwordHash = await bcrypt.hash(newPassword, salt);
    user.passwordChangedAt = new Date(Date.now() - 1000);
    await user.save();

    await sessionService.revokeAll(user._id, 'password');

    return { message: 'Password changed. Please log in again with your new password.' };
  },

  async getProfile(userId) {
    const user = await User.findById(userId).select('-passwordHash').lean();
    if (!user) {
      throw new AppError('User account not found', HTTP_STATUS.NOT_FOUND);
    }
    const shopSettings = await ShopSettings.findOne({ userId: user._id }).lean();
    return {
      ...user,
      profileImage: user.profilePicUrl || '',
      shopName: shopSettings?.shopName || '',
      shopSettings: shopSettings || null,
    };
  },

  async updateProfile(userId, updateData) {
    if (!userId) {
      throw new AppError('User authentication required', HTTP_STATUS.UNAUTHORIZED);
    }

    const existingUser = await User.findById(userId);
    if (!existingUser) {
      throw new AppError('User account not found', HTTP_STATUS.NOT_FOUND);
    }

    // Reject any attempts to modify registered email
    if (updateData.email !== undefined) {
      const cleanNewEmail = String(updateData.email).trim().toLowerCase();
      const currentEmail = String(existingUser.email || '').trim().toLowerCase();
      if (cleanNewEmail && cleanNewEmail !== currentEmail) {
        throw new AppError('Registered email address cannot be changed.', HTTP_STATUS.BAD_REQUEST);
      }
    }

    // Reject any attempts to modify login mobile ID here
    if (updateData.mobile !== undefined) {
      const cleanNewMobile = this.normalizeIndianMobile(updateData.mobile);
      const currentMobile = String(existingUser.mobile || '').trim();
      if (cleanNewMobile && cleanNewMobile !== currentMobile) {
        throw new AppError('Login mobile number cannot be modified from user profile.', HTTP_STATUS.BAD_REQUEST);
      }
    }

    const allowedUpdates = ['ownerName', 'profilePicUrl', 'profileImage'];
    const updateObj = {};
    for (const key of allowedUpdates) {
      if (updateData[key] !== undefined) {
        if (key === 'profileImage') {
          updateObj['profilePicUrl'] = updateData[key];
        } else if (key === 'ownerName') {
          const cleanName = String(updateData[key]).trim();
          if (!cleanName) {
            throw new AppError('Owner Name cannot be empty', HTTP_STATUS.BAD_REQUEST);
          }
          updateObj['ownerName'] = cleanName;
        } else {
          updateObj[key] = updateData[key];
        }
      }
    }

    if (updateData.shopName && typeof updateData.shopName === 'string') {
      await ShopSettings.findOneAndUpdate(
        { userId },
        { $set: { shopName: updateData.shopName.trim() } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
      );
    }

    const user = await User.findByIdAndUpdate(userId, { $set: updateObj }, { returnDocument: 'after' }).select('-passwordHash');

    const shopSettings = await ShopSettings.findOne({ userId });
    const userObj = user.toObject();
    return {
      ...userObj,
      profileImage: userObj.profilePicUrl || '',
      shopName: shopSettings?.shopName || '',
      shopSettings: shopSettings || null,
    };
  },
};

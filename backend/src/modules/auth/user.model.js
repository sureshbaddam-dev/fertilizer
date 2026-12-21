import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const userSchema = new mongoose.Schema(
  {
    ownerName: {
      type: String,
      required: [true, 'Owner name is required'],
      trim: true,
    },
    mobile: {
      type: String,
      required: [true, 'Mobile number is required'],
      unique: true,
      trim: true,
      index: true,
    },
    email: {
      type: String,
      default: '',
      trim: true,
      lowercase: true,
      index: true,
    },
    googleId: {
      type: String,
      default: null,
      sparse: true,
      index: true,
    },
    isProfileComplete: {
      type: Boolean,
      default: true,
    },
    profilePicUrl: {
      type: String,
      default: '',
    },
    passwordHash: {
      type: String,
      select: false,
    },
    passwordChangedAt: {
      type: Date,
      default: null,
    },
    // "Log out of all devices": access tokens without a session id (pre-multi-device) issued up to this
    // moment are refused. Tokens with a session id stop through their ended session.
    sessionsRevokedAt: {
      type: Date,
      default: null,
    },
    isMobileVerified: {
      type: Boolean,
      default: false,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    emailVerificationToken: {
      type: String,
      default: null,
      select: false,
    },
    emailVerificationExpires: {
      type: Date,
      default: null,
      select: false,
    },
    role: {
      type: String,
      enum: ['admin', 'owner', 'staff', 'super_admin', 'SUPER_ADMIN', 'ADMIN', 'FINANCE_ADMIN', 'SUPPORT_ADMIN', 'finance_admin', 'support_admin'],
      default: 'owner',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    // Admin sessions: raising the version ends all of them; only the latest refresh token (hashed) is valid
    adminSessionVersion: {
      type: Number,
      default: 0,
    },
    adminRefreshJtiHash: {
      type: String,
      default: null,
      select: false,
    },
    // Admin Panel password of the configured admin (ADMIN_USERNAME), once changed in the panel. Until then
    // ADMIN_PASSWORD_HASH is the password. The fingerprint is a SHA-256 of the ADMIN_PASSWORD_HASH in force
    // at the change: when the operator sets a different ADMIN_PASSWORD_HASH, that one works again (recovery).
    adminPasswordHash: {
      type: String,
      default: null,
      select: false,
    },
    adminEnvHashFingerprint: {
      type: String,
      default: null,
      select: false,
    },
    adminPasswordChangedAt: {
      type: Date,
      default: null,
    },
    currentRefreshToken: {
      type: String,
      default: null,
      select: false,
    },
    termsAccepted: {
      type: Boolean,
      default: false,
    },
    termsAcceptedAt: {
      type: Date,
      default: null,
    },
    termsVersion: {
      type: String,
      default: null,
    },
    legalAcceptance: {
      accepted: {
        type: Boolean,
        default: false,
      },
      acceptedAt: {
        type: Date,
        default: null,
      },
      termsVersion: {
        type: String,
        default: null,
      },
    },
  },
  {
    timestamps: true,
  }
);

// Method to compare password
userSchema.methods.comparePassword = async function (candidatePassword) {
  try {
    if (!candidatePassword || typeof candidatePassword !== 'string' || !this.passwordHash || typeof this.passwordHash !== 'string') {
      return false;
    }
    return await bcrypt.compare(candidatePassword, this.passwordHash);
  } catch (_err) {
    return false;
  }
};

export const User = mongoose.model('User', userSchema);

import mongoose from 'mongoose';

const adminNotificationSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
    },
    message: {
      type: String,
      required: true,
    },
    targetAudience: {
      type: String,
      enum: ['ALL_USERS', 'SELECTED_USERS', 'ACTIVE_SUBSCRIBERS', 'EXPIRING_SOON', 'EXPIRED_SUBSCRIPTIONS', 'DEMO_USERS', 'SPECIFIC_USER'],
      default: 'ALL_USERS',
    },
    // The one shop of an individual notification, as it was named when sent
    recipientLabel: {
      shopName: { type: String, default: '' },
      ownerName: { type: String, default: '' },
      mobile: { type: String, default: '' },
    },
    // Promotional image and/or video. Only the address of the stored file is kept here, never the file.
    attachments: [
      {
        _id: false,
        kind: { type: String, enum: ['image', 'video'], required: true },
        url: { type: String, required: true },
        publicId: { type: String, default: '' },
        format: { type: String, default: '' },
        bytes: { type: Number, default: 0 },
        originalName: { type: String, default: '' },
      },
    ],
    pushRequested: { type: Boolean, default: false },
    // Set by the Admin Panel for each send, so a repeated click or retry cannot send the same notification twice
    clientRequestId: { type: String, default: undefined },
    notificationType: {
      type: String,
      enum: [
        'SUBSCRIPTION_EXPIRY',
        'PAYMENT',
        'SYSTEM_ANNOUNCEMENT',
        'MAINTENANCE',
        'PROMOTIONAL',
        'GENERAL',
        'IMPORTANT',
        'SUBSCRIPTION',
        'ACCOUNT',
        'SYSTEM',
      ],
      default: 'GENERAL',
    },
    recipient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    type: {
      type: String,
      default: 'general',
    },
    targetUserIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
    sentByAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    sentByAdminName: {
      type: String,
      required: true,
    },
    deliveredCount: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

// One notification per Admin Panel send. Production creates indexes with `npm run db:indexes:apply`.
adminNotificationSchema.index(
  { clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: 'string' } } }
);
adminNotificationSchema.index({ createdAt: -1 });

export const AdminNotification = mongoose.model('AdminNotification', adminNotificationSchema);

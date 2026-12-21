import mongoose from 'mongoose';

// An announcement written in the Admin Panel. Publishing it creates an AdminNotification, which is what
// shops see in their notification bell, and sends a browser push where shops allowed it.
const announcementSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    category: {
      type: String,
      enum: ['SYSTEM_ANNOUNCEMENT', 'MAINTENANCE', 'IMPORTANT', 'PROMOTIONAL', 'GENERAL'],
      default: 'SYSTEM_ANNOUNCEMENT',
    },
    audience: { type: String, enum: ['ALL', 'SELECTED'], default: 'ALL' },
    targetUserIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    status: { type: String, enum: ['DRAFT', 'SCHEDULED', 'PUBLISHED', 'UNPUBLISHED'], default: 'DRAFT', index: true },
    scheduledAt: { type: Date, default: null },
    publishedAt: { type: Date, default: null },
    unpublishedAt: { type: Date, default: null },
    // The bell entry while published
    notificationId: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminNotification', default: null },
    // Shops it was published to, and browser push devices it was sent to (sent, not confirmed delivered)
    recipientCount: { type: Number, default: 0 },
    pushDeviceCount: { type: Number, default: 0 },
    createdBy: { adminId: { type: mongoose.Schema.Types.ObjectId, default: null }, adminName: { type: String, default: '' } },
    updatedBy: { adminId: { type: mongoose.Schema.Types.ObjectId, default: null }, adminName: { type: String, default: '' } },
    history: [
      {
        action: { type: String, required: true }, // CREATED, EDITED, SCHEDULED, PUBLISHED, UNPUBLISHED
        adminName: { type: String, default: '' },
        note: { type: String, default: '' },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

announcementSchema.index({ status: 1, scheduledAt: 1 });
announcementSchema.index({ createdAt: -1 });

export const Announcement = mongoose.model('Announcement', announcementSchema);

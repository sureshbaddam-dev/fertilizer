import mongoose from 'mongoose';

// A shop opened an admin notification in its bell. One row per shop and notification.
const announcementReadSchema = new mongoose.Schema(
  {
    notificationId: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminNotification', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    readAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

announcementReadSchema.index({ notificationId: 1, userId: 1 }, { unique: true, name: 'uniq_notification_user' });
announcementReadSchema.index({ userId: 1, readAt: -1 });

export const AnnouncementRead = mongoose.model('AnnouncementRead', announcementReadSchema);

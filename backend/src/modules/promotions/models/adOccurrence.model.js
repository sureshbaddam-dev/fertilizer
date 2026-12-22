import mongoose from 'mongoose';

// One scheduled time of one scheduled advertisement for one shop (for example "2026-12-22@09:00"). Created when the
// shop is online during that time's window; the unique index makes creating and claiming it safe when several tabs
// or requests arrive at once. Shops that were offline for a whole window have no row.
//   PENDING  due, not shown yet; `reason` says why (GAP: another advertisement was shown less than 30 minutes
//            earlier; SHOP_BUSY: billing open, unsaved work or a payment page). Still PENDING after its window
//            closed = missed for that reason.
//   GRANTED  given to one visit (tab) as its popup.  VIEWED  actually displayed.
//   MISSED   cannot be shown; `reason` DAILY_LIMIT: the shop already had this campaign's daily limit that day.
const adOccurrenceSchema = new mongoose.Schema(
  {
    adId: { type: mongoose.Schema.Types.ObjectId, ref: 'Advertisement', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    occurrenceKey: { type: String, required: true },
    // In the campaign's time zone
    localDate: { type: String, required: true },
    slot: { type: String, required: true },
    windowClosesAt: { type: Date, required: true },
    status: { type: String, enum: ['PENDING', 'GRANTED', 'VIEWED', 'MISSED'], required: true },
    reason: { type: String, enum: ['GAP', 'SHOP_BUSY', 'DAILY_LIMIT', null], default: null },
    visitId: { type: String, default: '' },
    grantedAt: { type: Date, default: null },
    viewedAt: { type: Date, default: null },
    dismissedAt: { type: Date, default: null },
    clickedAt: { type: Date, default: null },
    district: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

adOccurrenceSchema.index({ adId: 1, userId: 1, occurrenceKey: 1 }, { unique: true, name: 'uniq_ad_shop_occurrence' });
// Admin figures per campaign and day
adOccurrenceSchema.index({ adId: 1, localDate: 1 }, { name: 'ad_day' });
// Occurrence rows are not needed after 180 days (the per-shop figures in AdDelivery stay)
adOccurrenceSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60, name: 'ttl_180_days' });

export const AdOccurrence = mongoose.model('AdOccurrence', adOccurrenceSchema);

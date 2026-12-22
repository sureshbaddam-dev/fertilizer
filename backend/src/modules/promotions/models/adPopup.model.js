import mongoose from 'mongoose';

// NO LONGER WRITTEN (live delivery replaced "one decision per visit"). Rows written before that expire through the
// 30-day TTL below; the model stays so that index stays declared until they are gone.
// The popup decision for one website visit of one shop (a visit is one browser tab session).
const adPopupVisitSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    visitId: { type: String, required: true },
    adId: { type: mongoose.Schema.Types.ObjectId, ref: 'Advertisement', default: null },
    // NONE_ELIGIBLE, TOO_SOON (within the minimum gap) or SHOWN
    outcome: { type: String, enum: ['NONE_ELIGIBLE', 'TOO_SOON', 'SHOWN'], required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

adPopupVisitSchema.index({ userId: 1, visitId: 1 }, { unique: true, name: 'uniq_shop_visit' });
// Old visit decisions are not needed after 30 days
adPopupVisitSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60, name: 'ttl_30_days' });

// When a shop last got a popup, from any campaign, and which visit, advertisement and scheduled time took that
// turn. Claimed atomically, so two tabs at the same moment cannot both get one, while two requests of the same visit
// get the same advertisement. It is the 30-minute gap between any two popups of one shop.
const adPopupGapSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    lastPopupAt: { type: Date, required: true },
    visitId: { type: String, default: '' },
    adId: { type: mongoose.Schema.Types.ObjectId, ref: 'Advertisement', default: null },
    // The scheduled time of a SCHEDULED advertisement ('' for a once-per-shop one)
    occurrenceKey: { type: String, default: '' },
  },
  { timestamps: false }
);

export const AdPopupVisit = mongoose.model('AdPopupVisit', adPopupVisitSchema);
export const AdPopupGap = mongoose.model('AdPopupGap', adPopupGapSchema);

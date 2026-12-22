import mongoose from 'mongoose';

// What one shop did with one advertisement. One row per shop and advertisement, so every figure (delivered,
// viewed, clicked) counts a shop once however often requests repeat.
const adDeliverySchema = new mongoose.Schema(
  {
    adId: { type: mongoose.Schema.Types.ObjectId, ref: 'Advertisement', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    // The shop's district when it first received the advertisement, for district-wise figures
    district: { type: String, default: '' },
    deliveredAt: { type: Date, default: Date.now },
    // Given as this visit's popup (not necessarily displayed)
    popupGrantedAt: { type: Date, default: null },
    // Actually displayed (popup or opened from the Promotions section)
    viewedAt: { type: Date, default: null },
    viewedVia: { type: String, enum: ['POPUP', 'PROMOTIONS', null], default: null },
    // Popup closed by the shop
    dismissedAt: { type: Date, default: null },
    // View Details pressed
    clickedAt: { type: Date, default: null },
  },
  { timestamps: false }
);

adDeliverySchema.index({ adId: 1, userId: 1 }, { unique: true, name: 'uniq_ad_shop' });
adDeliverySchema.index({ userId: 1, adId: 1 });

export const AdDelivery = mongoose.model('AdDelivery', adDeliverySchema);

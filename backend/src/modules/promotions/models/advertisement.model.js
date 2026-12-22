import mongoose from 'mongoose';

// A paid advertisement by a fertilizer, seed or pesticide company, shown only to registered VEDIXA shops:
// once as a Dashboard popup, and in the Promotions section of the notification bell while it runs.
const mediaSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String, default: '' },
    format: { type: String, default: '' },
    bytes: { type: Number, default: 0 },
    originalName: { type: String, default: '' },
  },
  { _id: false }
);

// One targeted place. Values are normalized (lower case, single spaces); `label` is what the admin saw.
// A shop matches when its district is `district`, and, when given, its mandal and village/town match too.
const targetSchema = new mongoose.Schema(
  {
    district: { type: String, required: true },
    mandal: { type: String, default: '' },
    town: { type: String, default: '' },
    label: { type: String, default: '' },
  },
  { _id: false }
);

const advertisementSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: '', trim: true, maxlength: 2000 },
    companyName: { type: String, required: true, trim: true, maxlength: 120 },
    productName: { type: String, default: '', trim: true, maxlength: 120 },
    offerDetails: { type: String, default: '', trim: true, maxlength: 500 },
    // Optional advertiser page, https only, opened in a new tab from View Details
    detailsUrl: { type: String, default: '', trim: true, maxlength: 500 },
    image: { type: mediaSchema, default: null },
    video: { type: mediaSchema, default: null },

    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    // Higher first when several advertisements could be shown
    priority: { type: Number, default: 5, min: 1, max: 10 },
    // Optional: at most this many shops receive it (0 = no limit)
    maxShops: { type: Number, default: 0, min: 0 },

    // ALL_SHOPS, LOCATIONS (districts / mandals / towns) or SHOPS (listed shops only). Never a mix.
    targetMode: { type: String, enum: ['ALL_SHOPS', 'LOCATIONS', 'SHOPS'], default: 'ALL_SHOPS' },
    targets: { type: [targetSchema], default: [] },
    targetShopIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

    // DRAFT -> ACTIVE <-> PAUSED -> ENDED. Whether it is running also depends on startAt/endAt.
    status: { type: String, enum: ['DRAFT', 'ACTIVE', 'PAUSED', 'ENDED'], default: 'DRAFT', index: true },
    // Shops matching the targeting when it was last activated
    targetedShopsAtActivation: { type: Number, default: 0 },
    activatedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },

    createdBy: { adminId: { type: mongoose.Schema.Types.ObjectId, default: null }, adminName: { type: String, default: '' } },
    updatedBy: { adminId: { type: mongoose.Schema.Types.ObjectId, default: null }, adminName: { type: String, default: '' } },
    history: [
      {
        action: { type: String, required: true }, // CREATED, EDITED, ACTIVATED, PAUSED, ENDED
        adminName: { type: String, default: '' },
        note: { type: String, default: '' },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

advertisementSchema.index({ status: 1, startAt: 1, endAt: 1 });
advertisementSchema.index({ createdAt: -1 });

export const Advertisement = mongoose.model('Advertisement', advertisementSchema);

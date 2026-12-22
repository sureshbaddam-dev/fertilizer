// Rules of the Advertisements form. Pure functions, tested in Node. The server checks the same rules again.
import { MEDIA_RULES, checkMediaFile, formatFileSize } from '../Notifications/notificationForm.js';

export { MEDIA_RULES, checkMediaFile, formatFileSize };

export const LIMITS = { title: 120, description: 2000, companyName: 120, productName: 120, offerDetails: 500, detailsUrl: 500 };
export const MAX_PLACES = 200;
export const MAX_SHOPS = 50;

export const TARGET_MODES = [
  { value: 'ALL_SHOPS', label: 'All shops', hint: 'Every registered shop.' },
  { value: 'LOCATIONS', label: 'Places', hint: 'Shops whose saved district, mandal or village/town matches.' },
  { value: 'SHOPS', label: 'Chosen shops', hint: 'Only the shops you pick (up to 50).' },
];

/** What the advertisement is doing now, as the server reports it (displayStatus). */
export const STATUS_VIEW = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  SCHEDULED: { label: 'Scheduled', tone: 'info' },
  RUNNING: { label: 'Running', tone: 'success' },
  PAUSED: { label: 'Paused', tone: 'warning' },
  EXPIRED: { label: 'Expired', tone: 'danger' },
  ENDED: { label: 'Ended', tone: 'neutral' },
};

export const STATUS_FILTERS = [
  { value: '', label: 'All statuses' },
  ...Object.entries(STATUS_VIEW).map(([value, v]) => ({ value, label: v.label })),
];

/** Which actions the saved status (not the display status) allows. Mirrors the server's rules. */
export const allowedActions = (status) => ({
  edit: status !== 'ENDED',
  activate: status === 'DRAFT' || status === 'PAUSED',
  pause: status === 'ACTIVE',
  end: status === 'DRAFT' || status === 'ACTIVE' || status === 'PAUSED',
});

const pad = (n) => String(n).padStart(2, '0');

/** A date as the value of an <input type="datetime-local"> in the browser's time zone. */
export const toLocalInput = (value) => {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const parseLocal = (value) => {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

export const normalizePlace = (value) => String(value || '')
  .normalize('NFKC').toLowerCase().replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();

/** Same identity the server uses, so the same place is never added twice. */
export const placeKey = (t) => [t.district, t.mandal, t.town].map(normalizePlace).join('|');

export const placeLabel = (t) => {
  const parts = [];
  if (t.town) parts.push(t.town);
  if (t.mandal) parts.push(`${t.mandal} mandal`);
  parts.push(t.district);
  return t.mandal || t.town ? parts.join(', ') : `${t.district} district (all)`;
};

/** Adds a place unless it (or the same place) is already chosen. */
export const addPlace = (targets, place) => {
  const t = { district: String(place.district || '').trim(), mandal: String(place.mandal || '').trim(), town: String(place.town || '').trim() };
  if (!t.district) return targets;
  if (targets.some((x) => placeKey(x) === placeKey(t))) return targets;
  return [...targets, { ...t, label: placeLabel(t) }];
};

export const removePlace = (targets, place) => targets.filter((x) => placeKey(x) !== placeKey(place));

export const hasPlace = (targets, place) => targets.some((x) => placeKey(x) === placeKey(place));

export const emptyAdForm = (now = new Date()) => {
  const start = new Date(now.getTime());
  start.setSeconds(0, 0);
  const end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
  return {
    title: '', description: '', companyName: '', productName: '', offerDetails: '', detailsUrl: '',
    startAt: toLocalInput(start), endAt: toLocalInput(end),
    priority: '5', maxShops: '0',
    targetMode: 'ALL_SHOPS', targets: [], shops: [],
    image: null, video: null, removeImage: false, removeVideo: false,
  };
};

/** The form for editing a saved advertisement. `ad` is the server's view (with targetShops). */
export const formFromAd = (ad) => ({
  title: ad.title || '', description: ad.description || '', companyName: ad.companyName || '',
  productName: ad.productName || '', offerDetails: ad.offerDetails || '', detailsUrl: ad.detailsUrl || '',
  startAt: toLocalInput(ad.startAt), endAt: toLocalInput(ad.endAt),
  priority: String(ad.priority ?? 5), maxShops: String(ad.maxShops ?? 0),
  targetMode: ad.targetMode || 'ALL_SHOPS',
  targets: (ad.targets || []).map((t) => ({ district: t.district, mandal: t.mandal || '', town: t.town || '', label: t.label || placeLabel(t) })),
  shops: ad.targetShops || [],
  image: null, video: null, removeImage: false, removeVideo: false,
});

const isHttps = (v) => { try { return new URL(v).protocol === 'https:'; } catch { return false; } };

/**
 * Problems that stop the form from being saved, by field. Empty object when it can be saved.
 */
export const adFormProblems = (form) => {
  const p = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    if (String(form[key] || '').trim().length > max) p[key] = `At most ${max} characters.`;
  }
  if (!String(form.title || '').trim()) p.title = 'Enter the advertisement title.';
  if (!String(form.companyName || '').trim()) p.companyName = 'Enter the company name.';
  const link = String(form.detailsUrl || '').trim();
  if (link && !p.detailsUrl && !isHttps(link)) p.detailsUrl = 'Use a full https:// address.';

  const start = parseLocal(form.startAt);
  const end = parseLocal(form.endAt);
  if (!start) p.startAt = 'Choose a valid start date and time.';
  if (!end) p.endAt = 'Choose a valid end date and time.';
  if (start && end && end <= start) p.endAt = 'The end must be after the start.';

  const priority = Number(form.priority);
  if (!Number.isInteger(priority) || priority < 1 || priority > 10) p.priority = 'A whole number from 1 to 10.';
  const maxShops = Number(form.maxShops === '' ? 0 : form.maxShops);
  if (!Number.isInteger(maxShops) || maxShops < 0) p.maxShops = 'A whole number; 0 means no limit.';

  if (!TARGET_MODES.some((m) => m.value === form.targetMode)) p.targeting = 'Choose who sees it.';
  if (form.targetMode === 'LOCATIONS') {
    if (!form.targets?.length) p.targeting = 'Choose at least one district, mandal or village/town.';
    else if (form.targets.length > MAX_PLACES) p.targeting = `Choose at most ${MAX_PLACES} places.`;
  }
  if (form.targetMode === 'SHOPS') {
    if (!form.shops?.length) p.targeting = 'Choose at least one shop.';
    else if (form.shops.length > MAX_SHOPS) p.targeting = `Choose at most ${MAX_SHOPS} shops; use places for larger groups.`;
  }

  if (form.image) { const why = checkMediaFile('image', form.image); if (why) p.image = why; }
  if (form.video) { const why = checkMediaFile('video', form.video); if (why) p.video = why; }
  return p;
};

/** Whether the advertisement will still have a poster or video after saving (needed to activate it). */
export const willHaveMedia = (form, saved = null) => Boolean(
  form.image || form.video
  || (saved?.image && !form.removeImage)
  || (saved?.video && !form.removeVideo)
);

/** The targeting part of the request, as the server reads it (lists JSON-encoded, one mode only). */
export const targetingFields = (form) => {
  const fields = { targetMode: form.targetMode };
  if (form.targetMode === 'LOCATIONS') {
    fields.targets = JSON.stringify((form.targets || []).map(({ district, mandal, town, label }) => ({ district, mandal, town, label })));
  }
  if (form.targetMode === 'SHOPS') fields.targetShopIds = JSON.stringify((form.shops || []).map((s) => s.shopId));
  return fields;
};

/** The multipart body for create (saved = null) or edit. Dates are sent as exact moments (ISO, UTC). */
export const buildAdFormData = (form, { saved = null, FormDataImpl = globalThis.FormData } = {}) => {
  const body = new FormDataImpl();
  for (const key of Object.keys(LIMITS)) body.append(key, String(form[key] || '').trim());
  body.append('startAt', new Date(form.startAt).toISOString());
  body.append('endAt', new Date(form.endAt).toISOString());
  body.append('priority', String(Number(form.priority)));
  body.append('maxShops', String(Number(form.maxShops || 0)));
  for (const [k, v] of Object.entries(targetingFields(form))) body.append(k, v);
  if (form.image) body.append('image', form.image);
  if (form.video) body.append('video', form.video);
  if (saved) {
    if (form.removeImage && !form.image) body.append('removeImage', 'true');
    if (form.removeVideo && !form.video) body.append('removeVideo', 'true');
  }
  return body;
};

/** The popup preview's ad, shaped like what a shop receives. */
export const previewAd = (form, { saved = null, imageUrl = '', videoUrl = '' } = {}) => ({
  title: String(form.title || '').trim() || 'Advertisement title',
  companyName: String(form.companyName || '').trim() || 'Company name',
  productName: String(form.productName || '').trim(),
  offerDetails: String(form.offerDetails || '').trim(),
  description: String(form.description || '').trim(),
  detailsUrl: isHttps(String(form.detailsUrl || '').trim()) ? String(form.detailsUrl).trim() : '',
  imageUrl: imageUrl || (saved?.image && !form.removeImage ? saved.image.url : ''),
  videoUrl: videoUrl || (saved?.video && !form.removeVideo ? saved.video.url : ''),
  endAt: parseLocal(form.endAt)?.toISOString() || '',
});

/** "12 of 40 (30%)" */
export const share = (part, whole) => {
  if (!whole) return `${part}`;
  return `${part} of ${whole} (${Math.round((part / whole) * 100)}%)`;
};

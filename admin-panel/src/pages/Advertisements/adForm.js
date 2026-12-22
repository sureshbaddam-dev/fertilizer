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

// ---- Delivery: once per shop, or popping up at set daily times. The server checks the same rules (adSchedule.js).
export const DELIVERY_MODES = [
  { value: 'ONCE', label: 'Once per shop', hint: 'Each shop gets the popup once while the campaign runs.' },
  { value: 'SCHEDULED', label: 'At set times every day', hint: 'Pops up at the times you choose, on the days you choose.' },
];
export const POPUP_GAP_MINUTES = 30;
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
export const DEFAULT_WINDOW_MINUTES = 60;
export const MIN_WINDOW_MINUTES = 15;
export const MAX_WINDOW_MINUTES = 180;
export const MAX_SLOTS = 12;
export const WEEKDAYS = [
  { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' }, { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' }, { value: 7, label: 'Sun' },
];
export const TIMEZONES = [
  { value: 'Asia/Kolkata', label: 'India (IST, UTC+5:30)' },
  { value: 'Asia/Dubai', label: 'Dubai (UTC+4)' },
  { value: 'Asia/Kathmandu', label: 'Nepal (UTC+5:45)' },
  { value: 'Asia/Dhaka', label: 'Bangladesh (UTC+6)' },
  { value: 'Asia/Colombo', label: 'Sri Lanka (UTC+5:30)' },
  { value: 'Asia/Singapore', label: 'Singapore (UTC+8)' },
  { value: 'Europe/London', label: 'London (UK time)' },
  { value: 'America/New_York', label: 'New York (US Eastern)' },
  { value: 'UTC', label: 'UTC' },
];
/** The time zone list, with a saved zone that is not in it kept as a choice. */
export const timezoneOptions = (current) => (
  current && !TIMEZONES.some((t) => t.value === current) ? [...TIMEZONES, { value: current, label: current }] : TIMEZONES
);

/** What the missed scheduled times were missed for (the server's reasons), in plain words for the analytics. */
export const MISSED_REASONS = {
  GAP: 'Another advertisement was shown to this shop less than 30 minutes earlier, and this time\'s window closed first',
  SHOP_BUSY: 'The shop was busy for the whole window (billing open, unsaved work, a payment page or another dialog)',
  DAILY_LIMIT: 'The shop had already reached this campaign\'s daily limit',
};

const SLOT = /^([01]\d|2[0-3]):([0-5]\d)$/;
const slotMinutes = (slot) => Number(slot.slice(0, 2)) * 60 + Number(slot.slice(3, 5));

/** The closest two consecutive times (counting from the last to the first next day), or null for one time. */
export const closestSlots = (slots) => {
  const sorted = [...slots].sort();
  if (sorted.length < 2) return null;
  let best = null;
  sorted.forEach((a, i) => {
    const b = sorted[(i + 1) % sorted.length];
    const gap = (slotMinutes(b) - slotMinutes(a) + 1440) % 1440;
    if (!best || gap < best.gap) best = { a, b, gap };
  });
  return best;
};

/** What is wrong with the schedule part of the form, or '' when it can be saved. */
export const scheduleProblem = (form) => {
  if (form.deliveryMode !== 'SCHEDULED') return '';
  const slots = (form.slots || []).map((x) => String(x || '').trim());
  if (!slots.length) return 'Add at least one time.';
  if (slots.length > MAX_SLOTS) return `Add at most ${MAX_SLOTS} times.`;
  const bad = slots.find((x) => !SLOT.test(x));
  if (bad !== undefined) return `"${bad || '(empty)'}" is not a time. Use the 24-hour form, for example 09:00 or 18:30.`;
  const twice = slots.find((x, i) => slots.indexOf(x) !== i);
  if (twice) return `The time ${twice} is listed twice.`;
  const pair = closestSlots(slots);
  if (pair && pair.gap < POPUP_GAP_MINUTES) {
    return `Times must be at least ${POPUP_GAP_MINUTES} minutes apart (a shop never gets two popups closer than that): ${pair.a} and ${pair.b} are ${pair.gap} minutes apart.`;
  }
  const w = Number(form.windowMinutes);
  if (!Number.isInteger(w) || w < MIN_WINDOW_MINUTES || w > MAX_WINDOW_MINUTES) {
    return `How long each time stays open must be a whole number of minutes from ${MIN_WINDOW_MINUTES} to ${MAX_WINDOW_MINUTES}.`;
  }
  if (pair && w > pair.gap) {
    return `Each time must close before the next one starts: ${pair.a} and ${pair.b} are ${pair.gap} minutes apart, so a time can stay open at most ${pair.gap} minutes.`;
  }
  const limit = Number(form.dailyLimit);
  if (!Number.isInteger(limit) || limit < 1) return 'The daily limit must be a whole number, at least 1.';
  if (limit > slots.length) return `The daily limit (${limit}) cannot be more than the number of times (${slots.length}): each time pops up at most once a day.`;
  if (!form.weekdays?.length) return 'Choose at least one day of the week.';
  if (!form.timezone) return 'Choose a valid time zone.';
  return '';
};

/** The schedule as the server reads it (JSON in the multipart body). */
export const scheduleField = (form) => JSON.stringify({
  timezone: form.timezone || DEFAULT_TIMEZONE,
  slots: [...(form.slots || [])].map((x) => String(x).trim()).sort(),
  windowMinutes: Number(form.windowMinutes),
  dailyLimit: Number(form.dailyLimit),
  weekdays: [...(form.weekdays || [])].map(Number).sort((a, b) => a - b),
});

/** "09:00, 13:00 and 18:30 · Mon-Sat · up to 2 a day · open 60 min · Asia/Kolkata" */
export const describeSchedule = (schedule) => {
  if (!schedule?.slots?.length) return '';
  const times = schedule.slots.length === 1 ? schedule.slots[0] : `${schedule.slots.slice(0, -1).join(', ')} and ${schedule.slots.at(-1)}`;
  const days = schedule.weekdays?.length === 7 || !schedule.weekdays?.length
    ? 'every day'
    : WEEKDAYS.filter((d) => schedule.weekdays.includes(d.value)).map((d) => d.label).join(', ');
  return `${times} · ${days} · up to ${schedule.dailyLimit} a day · each open ${schedule.windowMinutes} min · ${schedule.timezone}`;
};

const scheduleDefaults = () => ({
  deliveryMode: 'ONCE', slots: ['10:00'], windowMinutes: String(DEFAULT_WINDOW_MINUTES), dailyLimit: '1',
  weekdays: WEEKDAYS.map((d) => d.value), timezone: DEFAULT_TIMEZONE,
});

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
    ...scheduleDefaults(),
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
  ...scheduleDefaults(),
  // Campaigns saved before scheduling existed have no delivery mode: they are once per shop
  ...(ad.deliveryMode === 'SCHEDULED' && ad.schedule ? {
    deliveryMode: 'SCHEDULED',
    slots: [...(ad.schedule.slots || [])],
    windowMinutes: String(ad.schedule.windowMinutes ?? DEFAULT_WINDOW_MINUTES),
    dailyLimit: String(ad.schedule.dailyLimit ?? 1),
    weekdays: [...(ad.schedule.weekdays || WEEKDAYS.map((d) => d.value))],
    timezone: ad.schedule.timezone || DEFAULT_TIMEZONE,
  } : {}),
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

  if (!DELIVERY_MODES.some((m) => m.value === (form.deliveryMode || 'ONCE'))) p.schedule = 'Choose how the advertisement is delivered.';
  else { const why = scheduleProblem(form); if (why) p.schedule = why; }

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
  const mode = form.deliveryMode === 'SCHEDULED' ? 'SCHEDULED' : 'ONCE';
  body.append('deliveryMode', mode);
  if (mode === 'SCHEDULED') body.append('schedule', scheduleField(form));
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

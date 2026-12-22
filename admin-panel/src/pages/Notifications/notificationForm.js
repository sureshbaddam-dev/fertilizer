// Rules of the Send Notification form. Pure functions, tested in Node. The server checks the same rules again.

export const AUDIENCE_OPTIONS = [
  { value: 'ALL_USERS', label: 'All users', hint: 'Every shop account.' },
  { value: 'ACTIVE_SUBSCRIBERS', label: 'Active subscribers', hint: 'Shops with a paid plan that is running now.' },
  { value: 'EXPIRING_SOON', label: 'Expiring subscriptions', hint: 'Plans that end within the next 7 days.' },
  { value: 'EXPIRED_SUBSCRIPTIONS', label: 'Expired subscriptions', hint: 'Plans that have ended and were not renewed.' },
  { value: 'DEMO_USERS', label: 'Demo users', hint: 'Shops on an active demo.' },
  { value: 'SPECIFIC_USER', label: 'Individual user', hint: 'Exactly one shop that you pick below.' },
];

export const CATEGORY_OPTIONS = [
  { value: 'SYSTEM_ANNOUNCEMENT', label: 'System announcement' },
  { value: 'SUBSCRIPTION_EXPIRY', label: 'Subscription expiry warning' },
  { value: 'PAYMENT', label: 'Payment and billing update' },
  { value: 'MAINTENANCE', label: 'Scheduled maintenance' },
  { value: 'PROMOTIONAL', label: 'Promotional offer' },
];

export const TITLE_MAX = 120;
export const MESSAGE_MAX = 2000;

export const MEDIA_RULES = {
  image: { maxBytes: 5 * 1024 * 1024, extensions: ['.jpg', '.jpeg', '.png', '.webp'], types: ['image/jpeg', 'image/png', 'image/webp'], accept: '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp', describe: 'JPG, JPEG, PNG or WEBP, up to 5 MB' },
  video: { maxBytes: 25 * 1024 * 1024, extensions: ['.mp4', '.webm'], types: ['video/mp4', 'video/webm'], accept: '.mp4,.webm,video/mp4,video/webm', describe: 'MP4 or WEBM, up to 25 MB' },
};

export const formatFileSize = (bytes) => {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/** Why this file cannot be attached as `kind`, or '' when it can. */
export const checkMediaFile = (kind, file) => {
  const rule = MEDIA_RULES[kind];
  if (!rule || !file) return 'Choose a file.';
  const name = String(file.name || '').toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  if (!rule.extensions.includes(ext) || !rule.types.includes(String(file.type || '').toLowerCase())) {
    return kind === 'image' ? 'The image must be a JPG, JPEG, PNG or WEBP file.' : 'The video must be an MP4 or WEBM file.';
  }
  if (!file.size) return 'This file is empty.';
  if (file.size > rule.maxBytes) {
    return `This ${kind} is ${formatFileSize(file.size)}. The limit is ${formatFileSize(rule.maxBytes)}.`;
  }
  return '';
};

/** Problems that stop the form from being sent, by field. Empty object when it can be sent. */
export const formProblems = ({ title, message, notificationType, targetAudience, recipient, image, video }) => {
  const problems = {};
  if (!String(title || '').trim()) problems.title = 'Enter a title.';
  else if (String(title).trim().length > TITLE_MAX) problems.title = `At most ${TITLE_MAX} characters.`;
  if (!String(message || '').trim()) problems.message = 'Enter the message.';
  else if (String(message).trim().length > MESSAGE_MAX) problems.message = `At most ${MESSAGE_MAX} characters.`;
  if (!CATEGORY_OPTIONS.some((c) => c.value === notificationType)) problems.notificationType = 'Choose a category.';
  if (!AUDIENCE_OPTIONS.some((a) => a.value === targetAudience)) problems.targetAudience = 'Choose who receives it.';
  if (targetAudience === 'SPECIFIC_USER' && !recipient?.shopId) problems.recipient = 'Pick the shop that should receive it.';
  if ((image || video) && notificationType !== 'PROMOTIONAL') problems.media = 'Images and videos can only be attached to a Promotional offer.';
  if (image) { const why = checkMediaFile('image', image); if (why) problems.image = why; }
  if (video) { const why = checkMediaFile('video', video); if (why) problems.video = why; }
  return problems;
};

/**
 * The request body. A shop ID is sent only for "Individual user", so a broadcast never carries one and an
 * individual notification can never fall back to a broadcast. Files go as multipart only for promotions.
 */
export const buildNotificationBody = (form, { clientRequestId, FormDataImpl = globalThis.FormData } = {}) => {
  const fields = {
    title: String(form.title || '').trim(),
    message: String(form.message || '').trim(),
    notificationType: form.notificationType,
    targetAudience: form.targetAudience,
    sendPush: form.sendPush ? 'true' : 'false',
    clientRequestId,
  };
  if (form.targetAudience === 'SPECIFIC_USER') fields.targetUserId = form.recipient?.shopId || '';
  const files = form.notificationType === 'PROMOTIONAL' ? { image: form.image || null, video: form.video || null } : {};
  if (!files.image && !files.video) return { ...fields, sendPush: Boolean(form.sendPush) };
  const body = new FormDataImpl();
  Object.entries(fields).forEach(([k, v]) => { if (v !== undefined) body.append(k, v); });
  if (files.image) body.append('image', files.image, files.image.name);
  if (files.video) body.append('video', files.video, files.video.name);
  return body;
};

/** Who a sent notification went to, for the history table. */
export const describeTarget = (n) => {
  if (n?.targetAudience === 'SPECIFIC_USER') {
    const r = n.recipient || {};
    return r.shopName || r.ownerName ? `${r.shopName || r.ownerName}${r.mobile ? ` (${r.mobile})` : ''}` : 'One shop';
  }
  return n?.audienceLabel || AUDIENCE_OPTIONS.find((a) => a.value === n?.targetAudience)?.label || n?.targetAudience || '—';
};

export const categoryLabel = (value) => CATEGORY_OPTIONS.find((c) => c.value === value)?.label || value || '—';

/** A fresh ID for one send attempt; the server returns the first notification when the same ID repeats. */
export const newRequestId = () => (globalThis.crypto?.randomUUID
  ? globalThis.crypto.randomUUID()
  : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

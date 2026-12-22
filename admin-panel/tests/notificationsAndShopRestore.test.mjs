// Send Notification form rules (audience, individual recipient, promotional media) and the API calls of the
// notification, shop backup and shop restore screens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import axios from 'axios';

register('data:text/javascript,' + encodeURIComponent(`
export async function load(url, context, next) {
  const result = await next(url, context);
  if (!url.endsWith('/src/services/adminApiService.js')) return result;
  const env = JSON.stringify({ VITE_API_URL: 'https://api.example.test', PROD: false, DEV: true });
  return { ...result, format: 'module', source: String(result.source).replaceAll('import.meta.env', '(' + env + ')') };
}`));

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

const form = await import('../src/pages/Notifications/notificationForm.js');
const MB = 1024 * 1024;
const file = (name, type, size) => ({ name, type, size });
const SHOP = { shopId: '64b000000000000000000001', shopName: 'Sri Lakshmi Agro', ownerName: 'Ravi', mobile: '9876543210' };
const base = { title: 'Offer', message: 'Ten percent off', notificationType: 'SYSTEM_ANNOUNCEMENT', targetAudience: 'ALL_USERS', recipient: null, image: null, video: null, sendPush: true };

test('audience options: all, active, expiring, expired, demo and one individual shop', () => {
  assert.deepEqual(form.AUDIENCE_OPTIONS.map((a) => a.value), ['ALL_USERS', 'ACTIVE_SUBSCRIBERS', 'EXPIRING_SOON', 'EXPIRED_SUBSCRIPTIONS', 'DEMO_USERS', 'SPECIFIC_USER']);
  assert.ok(form.CATEGORY_OPTIONS.some((c) => c.value === 'PROMOTIONAL'));
});

test('media: only JPG/JPEG/PNG/WEBP images up to 5 MB and MP4/WEBM videos up to 25 MB', () => {
  assert.equal(form.checkMediaFile('image', file('offer.JPG', 'image/jpeg', MB)), '');
  assert.equal(form.checkMediaFile('image', file('offer.webp', 'image/webp', 5 * MB)), '');
  assert.match(form.checkMediaFile('image', file('offer.gif', 'image/gif', MB)), /JPG, JPEG, PNG or WEBP/);
  assert.match(form.checkMediaFile('image', file('offer.png', 'image/png', 5 * MB + 1)), /limit is 5\.0 MB/);
  assert.match(form.checkMediaFile('image', file('offer.png', 'image/png', 0)), /empty/);
  assert.equal(form.checkMediaFile('video', file('clip.mp4', 'video/mp4', 25 * MB)), '');
  assert.equal(form.checkMediaFile('video', file('clip.webm', 'video/webm', MB)), '');
  assert.match(form.checkMediaFile('video', file('clip.mov', 'video/quicktime', MB)), /MP4 or WEBM/);
  assert.match(form.checkMediaFile('video', file('clip.mp4', 'video/mp4', 25 * MB + 1)), /limit is 25\.0 MB/);
  assert.match(form.checkMediaFile('video', file('clip.png', 'image/png', MB)), /MP4 or WEBM/, 'an image is not a video');
});

test('form rules: an individual notification needs one shop; media only on promotions', () => {
  assert.deepEqual(form.formProblems(base), {});
  assert.ok(form.formProblems({ ...base, title: ' ' }).title);
  assert.ok(form.formProblems({ ...base, title: 'x'.repeat(121) }).title);
  assert.ok(form.formProblems({ ...base, message: 'x'.repeat(2001) }).message);
  assert.ok(form.formProblems({ ...base, targetAudience: 'SPECIFIC_USER' }).recipient, 'no shop picked yet');
  assert.deepEqual(form.formProblems({ ...base, targetAudience: 'SPECIFIC_USER', recipient: SHOP }), {});
  assert.ok(form.formProblems({ ...base, image: file('a.png', 'image/png', 10) }).media);
  assert.deepEqual(form.formProblems({ ...base, notificationType: 'PROMOTIONAL', image: file('a.png', 'image/png', 10), video: file('a.mp4', 'video/mp4', 10) }), {});
  assert.ok(form.formProblems({ ...base, notificationType: 'PROMOTIONAL', video: file('a.mp4', 'video/mp4', 26 * MB) }).video);
});

class FakeFormData {
  constructor() { this.entries = []; }
  append(k, v, name) { this.entries.push([k, v, name]); }
  get(k) { return this.entries.find((e) => e[0] === k)?.[1]; }
  keys() { return this.entries.map((e) => e[0]); }
}

test('request body: a broadcast never carries a shop, an individual one always does, files only on promotions', () => {
  const broadcast = form.buildNotificationBody({ ...base, recipient: SHOP }, { clientRequestId: 'r1' });
  assert.equal(broadcast.targetUserId, undefined, 'a shop left over from an earlier choice is not sent with a broadcast');
  assert.equal(broadcast.clientRequestId, 'r1');
  assert.equal(broadcast.sendPush, true);

  const one = form.buildNotificationBody({ ...base, targetAudience: 'SPECIFIC_USER', recipient: SHOP, sendPush: false }, { clientRequestId: 'r2' });
  assert.equal(one.targetUserId, SHOP.shopId);
  assert.equal(one.sendPush, false);

  const notPromo = form.buildNotificationBody({ ...base, image: file('a.png', 'image/png', 10) }, { clientRequestId: 'r3', FormDataImpl: FakeFormData });
  assert.ok(!(notPromo instanceof FakeFormData), 'files are dropped unless the category is a promotion');

  const promo = form.buildNotificationBody(
    { ...base, notificationType: 'PROMOTIONAL', image: file('a.png', 'image/png', 10), video: file('b.mp4', 'video/mp4', 10) },
    { clientRequestId: 'r4', FormDataImpl: FakeFormData },
  );
  assert.ok(promo instanceof FakeFormData);
  assert.deepEqual(promo.keys(), ['title', 'message', 'notificationType', 'targetAudience', 'sendPush', 'clientRequestId', 'image', 'video']);
  assert.equal(promo.get('sendPush'), 'true');
});

test('history: who it went to', () => {
  assert.equal(form.describeTarget({ targetAudience: 'SPECIFIC_USER', recipient: { shopName: 'Sri Lakshmi Agro', mobile: '9876543210' } }), 'Sri Lakshmi Agro (9876543210)');
  assert.equal(form.describeTarget({ targetAudience: 'EXPIRED_SUBSCRIPTIONS', audienceLabel: 'Expired subscriptions' }), 'Expired subscriptions');
  assert.equal(form.describeTarget({ targetAudience: 'ALL_USERS' }), 'All users');
  assert.notEqual(form.newRequestId(), form.newRequestId());
});

test('notification, shop backup and shop restore API calls use the server routes', async () => {
  const calls = [];
  axios.defaults.adapter = async (config) => {
    const path = String(config.url).replace('https://api.example.test/api/v1', '');
    if (path === '/auth/csrf-token') return { data: { data: { csrfToken: 'csrf' } }, status: 200, statusText: 'OK', headers: {}, config };
    calls.push({ method: config.method, path, params: config.params, body: config.data && typeof config.data === 'string' ? JSON.parse(config.data) : config.data });
    return { data: { data: { ok: true } }, status: 200, statusText: 'OK', headers: {}, config };
  };
  const { adminApiService } = await import('../src/services/adminApiService.js');

  await adminApiService.getNotificationsHistory({ page: 2, audience: 'SPECIFIC_USER' });
  await adminApiService.searchNotificationRecipients('98765');
  await adminApiService.sendAdminNotification({ title: 't', message: 'm', notificationType: 'PAYMENT', targetAudience: 'ALL_USERS', clientRequestId: 'r1' });
  await adminApiService.searchBackupShops('lakshmi');
  await adminApiService.previewShopBackup(SHOP.shopId);
  await adminApiService.previewShopRestore('SHOP-1', { destinationShopId: SHOP.shopId });
  await adminApiService.executeShopRestore('SHOP-1', { destinationShopId: SHOP.shopId, confirmationText: 'RESTORE', planHash: 'h' });

  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'get /admin/notifications/history',
    'get /admin/notifications/recipients',
    'post /admin/notifications/send',
    'get /admin/backups/shops',
    'get /admin/backups/shop/preview',
    'post /admin/backups/SHOP-1/shop-restore/preview',
    'post /admin/backups/SHOP-1/shop-restore/execute',
  ]);
  assert.deepEqual(calls[0].params, { page: 2, limit: 10, audience: 'SPECIFIC_USER' });
  assert.deepEqual(calls[1].params, { search: '98765', limit: 8 });
  assert.deepEqual(calls[3].params, { search: 'lakshmi', limit: 10 });
  assert.deepEqual(calls[4].params, { shopId: SHOP.shopId });
  assert.deepEqual(calls[6].body, { destinationShopId: SHOP.shopId, confirmationText: 'RESTORE', planHash: 'h' });

  assert.equal(adminApiService.mediaUrl('/uploads/notifications/a.png'), 'https://api.example.test/uploads/notifications/a.png');
  assert.equal(adminApiService.mediaUrl('https://res.cloudinary.com/x/a.png'), 'https://res.cloudinary.com/x/a.png');
});

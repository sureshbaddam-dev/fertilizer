// Advertisements form rules (dates, media, targeting, request body) and the API paths of the Advertisements page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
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

const ad = await import('../src/pages/Advertisements/adForm.js');
const MB = 1024 * 1024;
const file = (name, type, size) => ({ name, type, size });

class RecordingFormData {
  constructor() { this.entries = []; }
  append(k, v) { this.entries.push([k, v]); }
  get(k) { return this.entries.find(([key]) => key === k)?.[1]; }
  has(k) { return this.entries.some(([key]) => key === k); }
}

const valid = () => ({
  ...ad.emptyAdForm(new Date('2026-12-22T10:00:00')),
  title: '10% off DAP', companyName: 'Green Agro Ltd',
});

test('a new form is valid once title and company are filled; it defaults to all shops for 7 days', () => {
  const f = valid();
  assert.deepEqual(ad.adFormProblems(f), {});
  assert.equal(f.targetMode, 'ALL_SHOPS');
  assert.equal(f.priority, '5');
  assert.equal(new Date(f.endAt) - new Date(f.startAt), 7 * 24 * 60 * 60 * 1000);
  const empty = ad.adFormProblems(ad.emptyAdForm());
  assert.ok(empty.title && empty.companyName);
});

test('dates: invalid dates and an end at or before the start are refused', () => {
  assert.ok(ad.adFormProblems({ ...valid(), startAt: 'not a date' }).startAt);
  assert.ok(ad.adFormProblems({ ...valid(), endAt: '' }).endAt);
  assert.match(ad.adFormProblems({ ...valid(), startAt: '2026-12-22T10:00', endAt: '2026-12-22T10:00' }).endAt, /after the start/);
  assert.match(ad.adFormProblems({ ...valid(), startAt: '2026-12-22T10:00', endAt: '2026-12-21T10:00' }).endAt, /after the start/);
});

test('priority 1-10, shop limit a whole number, link https only, lengths limited', () => {
  for (const p of ['0', '11', '2.5', 'x']) assert.ok(ad.adFormProblems({ ...valid(), priority: p }).priority, p);
  assert.ok(ad.adFormProblems({ ...valid(), maxShops: '-1' }).maxShops);
  assert.deepEqual(ad.adFormProblems({ ...valid(), maxShops: '' }), {});
  assert.match(ad.adFormProblems({ ...valid(), detailsUrl: 'http://example.com' }).detailsUrl, /https/);
  assert.ok(ad.adFormProblems({ ...valid(), detailsUrl: 'javascript:alert(1)' }).detailsUrl);
  assert.deepEqual(ad.adFormProblems({ ...valid(), detailsUrl: 'https://example.com/offer' }), {});
  assert.ok(ad.adFormProblems({ ...valid(), title: 'x'.repeat(121) }).title);
});

test('media: unsupported files and oversize files are refused (same rules as notifications)', () => {
  assert.deepEqual(ad.adFormProblems({ ...valid(), image: file('poster.png', 'image/png', MB) }), {});
  assert.match(ad.adFormProblems({ ...valid(), image: file('poster.gif', 'image/gif', MB) }).image, /JPG, JPEG, PNG or WEBP/);
  assert.match(ad.adFormProblems({ ...valid(), video: file('clip.avi', 'video/x-msvideo', MB) }).video, /MP4 or WEBM/);
  assert.match(ad.adFormProblems({ ...valid(), video: file('clip.mp4', 'video/mp4', 26 * MB) }).video, /limit/);
  assert.equal(ad.willHaveMedia(valid()), false);
  assert.equal(ad.willHaveMedia({ ...valid(), image: file('p.png', 'image/png', 1) }), true);
  const saved = { image: { url: 'https://x/p.png' } };
  assert.equal(ad.willHaveMedia(valid(), saved), true);
  assert.equal(ad.willHaveMedia({ ...valid(), removeImage: true }, saved), false);
});

test('places: several districts, mandals and towns; the same place is never added twice', () => {
  let t = [];
  t = ad.addPlace(t, { district: 'Guntur' });
  t = ad.addPlace(t, { district: 'Krishna' });
  t = ad.addPlace(t, { district: 'Guntur', mandal: 'Tenali' });
  t = ad.addPlace(t, { district: ' guntur. ', mandal: 'TENALI' }); // same place, typed differently
  t = ad.addPlace(t, { district: 'Guntur', town: 'Kollipara' });
  t = ad.addPlace(t, { district: '', town: 'Nowhere' }); // a district is required
  assert.equal(t.length, 4);
  assert.deepEqual(t.map((x) => x.label), ['Guntur district (all)', 'Krishna district (all)', 'Tenali mandal, Guntur', 'Kollipara, Guntur']);
  assert.equal(ad.hasPlace(t, { district: 'GUNTUR', mandal: 'tenali' }), true);
  t = ad.removePlace(t, { district: 'krishna' });
  assert.equal(t.length, 3);
});

test('targeting: an empty place or shop list is refused; at most 50 shops', () => {
  assert.match(ad.adFormProblems({ ...valid(), targetMode: 'LOCATIONS', targets: [] }).targeting, /at least one/);
  assert.match(ad.adFormProblems({ ...valid(), targetMode: 'SHOPS', shops: [] }).targeting, /at least one shop/);
  const shops = Array.from({ length: 51 }, (_, i) => ({ shopId: `64b0000000000000000000${String(i).padStart(2, '0')}` }));
  assert.match(ad.adFormProblems({ ...valid(), targetMode: 'SHOPS', shops }).targeting, /at most 50/);
  assert.match(ad.adFormProblems({ ...valid(), targetMode: 'NOBODY' }).targeting, /Choose who/);
});

test('request body: one targeting mode only, lists JSON-encoded, dates as exact moments', () => {
  const places = { ...valid(), targetMode: 'LOCATIONS', targets: ad.addPlace([], { district: 'Guntur', mandal: 'Tenali' }), shops: [{ shopId: 'S1' }] };
  const body = ad.buildAdFormData(places, { FormDataImpl: RecordingFormData });
  assert.equal(body.get('targetMode'), 'LOCATIONS');
  assert.deepEqual(JSON.parse(body.get('targets')), [{ district: 'Guntur', mandal: 'Tenali', town: '', label: 'Tenali mandal, Guntur' }]);
  assert.equal(body.has('targetShopIds'), false, 'a place advertisement never carries shop IDs');
  assert.equal(body.get('startAt'), new Date(places.startAt).toISOString());
  assert.equal(body.get('priority'), '5');
  assert.equal(body.has('removeImage'), false);

  const shops = ad.buildAdFormData({ ...valid(), targetMode: 'SHOPS', shops: [{ shopId: 'A' }, { shopId: 'B' }], targets: [{ district: 'x' }] }, { FormDataImpl: RecordingFormData });
  assert.deepEqual(JSON.parse(shops.get('targetShopIds')), ['A', 'B']);
  assert.equal(shops.has('targets'), false);

  const all = ad.targetingFields({ ...valid(), targets: [{ district: 'x' }], shops: [{ shopId: 'A' }] });
  assert.deepEqual(all, { targetMode: 'ALL_SHOPS' });
});

test('editing: removing a saved file is sent only when no new file replaces it', () => {
  const saved = { image: { url: 'https://x/p.png' }, video: { url: 'https://x/v.mp4' } };
  const img = file('new.png', 'image/png', 10);
  const body = ad.buildAdFormData({ ...valid(), removeImage: true, removeVideo: true, image: img }, { saved, FormDataImpl: RecordingFormData });
  assert.equal(body.has('removeImage'), false);
  assert.equal(body.get('removeVideo'), 'true');
  assert.equal(body.get('image'), img);
});

test('edit form starts from the saved advertisement', () => {
  const f = ad.formFromAd({
    title: 'T', companyName: 'C', startAt: '2026-12-22T04:30:00.000Z', endAt: '2026-12-29T04:30:00.000Z', priority: 8, maxShops: 100,
    targetMode: 'LOCATIONS', targets: [{ district: 'guntur', mandal: '', town: 'kollipara', label: 'Kollipara, Guntur' }], targetShops: [],
  });
  assert.equal(f.priority, '8');
  assert.equal(f.maxShops, '100');
  assert.equal(new Date(f.startAt).toISOString(), '2026-12-22T04:30:00.000Z');
  assert.equal(f.targets[0].label, 'Kollipara, Guntur');
  assert.deepEqual(ad.adFormProblems(f), {});
});

test('status labels and the actions each saved status allows (mirrors the server)', () => {
  assert.deepEqual(Object.keys(ad.STATUS_VIEW), ['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'EXPIRED', 'ENDED']);
  assert.deepEqual(ad.allowedActions('DRAFT'), { edit: true, activate: true, pause: false, end: true });
  assert.deepEqual(ad.allowedActions('ACTIVE'), { edit: true, activate: false, pause: true, end: true });
  assert.deepEqual(ad.allowedActions('PAUSED'), { edit: true, activate: true, pause: false, end: true });
  assert.deepEqual(ad.allowedActions('ENDED'), { edit: false, activate: false, pause: false, end: false });
});

test('preview shows what a shop gets; a non-https link is not shown', () => {
  const p = ad.previewAd({ ...valid(), detailsUrl: 'http://x.test', offerDetails: 'Buy 10 get 1' }, { saved: { image: { url: 'https://x/p.png' } } });
  assert.equal(p.detailsUrl, '');
  assert.equal(p.imageUrl, 'https://x/p.png');
  assert.equal(p.offerDetails, 'Buy 10 get 1');
  assert.equal(ad.previewAd({ ...valid(), removeImage: true }, { saved: { image: { url: 'https://x/p.png' } } }).imageUrl, '');
});

test('the preview video never plays by itself', () => {
  for (const f of ['AdPreview.jsx', 'AdvertisementEditor.jsx']) {
    const src = readFileSync(new URL(`../src/pages/Advertisements/${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /autoPlay/i, f);
  }
});

test('Advertisements API calls use the admin server routes', async () => {
  const calls = [];
  axios.defaults.adapter = async (config) => {
    const path = String(config.url).replace('https://api.example.test/api/v1', '');
    if (path === '/auth/csrf-token') return { data: { data: { csrfToken: 'csrf' } }, status: 200, statusText: 'OK', headers: {}, config };
    calls.push({ method: config.method, path, params: config.params, body: config.data && typeof config.data === 'string' ? JSON.parse(config.data) : config.data });
    return { data: { data: { ok: true } }, status: 200, statusText: 'OK', headers: {}, config };
  };
  const { adminApiService } = await import('../src/services/adminApiService.js');
  const id = '64b000000000000000000009';
  const fd = new RecordingFormData();

  await adminApiService.getAdvertisements({ status: 'RUNNING' });
  await adminApiService.getAdvertisement(id);
  await adminApiService.createAdvertisement(fd);
  await adminApiService.updateAdvertisement(id, fd);
  await adminApiService.activateAdvertisement(id);
  await adminApiService.pauseAdvertisement(id);
  await adminApiService.endAdvertisement(id);
  await adminApiService.getAdvertisementPlaces();
  await adminApiService.getAdvertisementAudience({ targetMode: 'ALL_SHOPS' });
  await adminApiService.getAdvertisementAnalytics(id);

  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'get /admin/advertisements',
    `get /admin/advertisements/${id}`,
    'post /admin/advertisements',
    `patch /admin/advertisements/${id}`,
    `post /admin/advertisements/${id}/activate`,
    `post /admin/advertisements/${id}/pause`,
    `post /admin/advertisements/${id}/end`,
    'get /admin/advertisements/places',
    'post /admin/advertisements/audience',
    `get /admin/advertisements/${id}/analytics`,
  ]);
  assert.deepEqual(calls[0].params, { page: 1, limit: 20, status: 'RUNNING' });
  assert.deepEqual(calls[8].body, { targetMode: 'ALL_SHOPS' });
});

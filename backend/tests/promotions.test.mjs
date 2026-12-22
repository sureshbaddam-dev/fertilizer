// Paid advertisements: admin management, one popup per visit with a 30-minute gap, place targeting from the
// shop's own saved settings, campaign states, figures counted once per shop, and shop isolation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { User } = await import('../src/modules/auth/user.model.js');
const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { setMediaStorage } = await import('../src/modules/admin/services/mediaStorage.service.js');
const { Advertisement } = await import('../src/modules/promotions/models/advertisement.model.js');
const { AdDelivery } = await import('../src/modules/promotions/models/adDelivery.model.js');
const { AdPopupVisit, AdPopupGap } = await import('../src/modules/promotions/models/adPopup.model.js');
const { popupOrder, invalidateRunningAds } = await import('../src/modules/promotions/services/promotion.service.js');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 2)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64, 1)]);
const stored = [];
const removed = [];
let failStorage = false;
setMediaStorage({
  async save(kind, file, folder) {
    if (failStorage) throw new Error('storage offline');
    stored.push({ kind, folder });
    return { url: `https://media.example.test/${folder}/${kind}/${stored.length}`, publicId: `stub/${kind}/${stored.length}`, format: 'x' };
  },
  async remove(kind, publicId) { removed.push(publicId); },
});

let server;
let superAdmin; let admin; let support; let finance;
let seq = 0;
const DAY = 864e5;
const visit = () => `visit-${Date.now().toString(36)}-${(seq += 1)}`;

const shop = async (name, place = {}) => {
  seq += 1;
  const user = await User.create({ ownerName: name, mobile: `96${String(seq).padStart(8, '0')}`, email: `promo${seq}@example.test`, emailVerified: true });
  await ShopSettings.create({ userId: user._id, shopName: `${name} Fertilizers`, district: place.district || '', mandal: place.mandal || '', village: place.town || '' });
  return { user, call: await server.signIn(user) };
};
const form = (fields, files = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  for (const [name, [buffer, filename, type]] of Object.entries(files)) f.append(name, new Blob([buffer], { type }), filename);
  return f;
};
const fields = (extra = {}) => ({
  title: 'Kharif offer', companyName: 'Nagarjuna Agro Chem', productName: 'DAP 50kg', offerDetails: '10% off',
  startAt: new Date(Date.now() - 60e3).toISOString(), endAt: new Date(Date.now() + 7 * DAY).toISOString(),
  targetMode: 'ALL_SHOPS', ...extra,
});
const poster = { image: [PNG, 'poster.png', 'image/png'] };
/** Creates (and by default activates) an advertisement through the Admin Panel API. */
const makeAd = async (extra = {}, { activate = true, files = poster } = {}) => {
  const res = await superAdmin('POST', '/admin/advertisements', form(fields(extra), files));
  assert.equal(res.status, 201, res.text);
  if (activate) {
    const a = await superAdmin('POST', `/admin/advertisements/${res.data._id}/activate`);
    assert.equal(a.status, 200, a.text);
  }
  return String(res.data._id);
};
const popup = async (s, visitId) => {
  const res = await s.call('POST', '/promotions/popup', { visitId });
  assert.equal(res.status, 200, res.text);
  return res.data;
};
const listed = async (s) => {
  const res = await s.call('GET', '/promotions');
  assert.equal(res.status, 200, res.text);
  return res.data.items;
};
const backdateGap = (s, minutes = 31) => AdPopupGap.updateOne({ userId: s.user._id }, { $set: { lastPopupAt: new Date(Date.now() - minutes * 60e3) } });

before(async () => {
  await connectTestDb();
  await Promise.all([AdDelivery.init(), AdPopupVisit.init(), AdPopupGap.init()]);
  server = await startServer();
  superAdmin = await adminAs(server, 'super_admin', 91);
  admin = await adminAs(server, 'admin', 92);
  support = await adminAs(server, 'support_admin', 93);
  finance = await adminAs(server, 'finance_admin', 94);
});
after(async () => { setMediaStorage(null); await server.close(); await closeTestDb(); });
beforeEach(async () => {
  // Each test starts with no advertisements and no shops
  await Promise.all([Advertisement.deleteMany({}), AdDelivery.deleteMany({}), AdPopupVisit.deleteMany({}), AdPopupGap.deleteMany({})]);
  const shops = await User.find({ email: /@example\.test$/, role: 'owner' }, '_id').lean();
  await ShopSettings.deleteMany({ userId: { $in: shops.map((u) => u._id) } });
  await User.deleteMany({ _id: { $in: shops.map((u) => u._id) } });
});

test('admin: only super_admin and admin manage; dates, media, links and targets are checked; the reach is shown first', async () => {
  const g1 = await shop('Guntur One', { district: 'Guntur' });
  await shop('Guntur Two', { district: '  GUNTUR ', mandal: 'Tenali' });
  await shop('Krishna One', { district: 'Krishna' });
  await shop('No Place');

  for (const caller of [support, finance]) {
    assert.equal((await caller('GET', '/admin/advertisements')).status, 403);
    assert.equal((await caller('POST', '/admin/advertisements', form(fields(), poster))).status, 403);
  }
  assert.ok([401, 403].includes((await g1.call('GET', '/admin/advertisements')).status), 'a shop cannot manage advertisements');

  const refused = async (extra, files, pattern) => {
    const res = await admin('POST', '/admin/advertisements', form(fields(extra), files));
    assert.equal(res.status, 400, res.text);
    assert.match(res.json?.message || res.text, pattern);
  };
  await refused({ endAt: new Date(Date.now() - DAY).toISOString() }, poster, /end date must be after the start/);
  await refused({ startAt: 'not a date' }, poster, /not a valid date/);
  await refused({}, { image: [GIF, 'poster.gif', 'image/gif'] }, /JPG, JPEG, PNG or WEBP/);
  await refused({}, { image: [Buffer.alloc(80, 7), 'poster.png', 'image/png'] }, /not a real/);
  await refused({}, { video: [PNG, 'clip.mp4', 'video/mp4'] }, /not a real MP4/);
  await refused({ detailsUrl: 'http://example.test/offer' }, poster, /https/);
  await refused({ targetMode: 'LOCATIONS', targets: [] }, poster, /at least one district/);
  await refused({ targetMode: 'SHOPS', targetShopIds: [String(admin.user._id)] }, poster, /does not exist/);
  assert.equal(await Advertisement.countDocuments(), 0, 'nothing refused was saved');

  // Places come from shop data, matched ignoring case and spaces
  const places = await admin('GET', '/admin/advertisements/places');
  assert.equal(places.status, 200);
  const guntur = places.data.districts.find((d) => d.key === 'guntur');
  assert.equal(guntur.shops, 2);
  assert.deepEqual(guntur.mandals.map((m) => m.key), ['tenali']);
  assert.equal(places.data.shopsWithoutDistrict, 1);

  const reach = await admin('POST', '/admin/advertisements/audience', { targetMode: 'LOCATIONS', targets: [{ district: 'Guntur' }] });
  assert.equal(reach.status, 200, reach.text);
  assert.equal(reach.data.matchingShops, 2);
  assert.equal((await admin('POST', '/admin/advertisements/audience', { targetMode: 'ALL_SHOPS' })).data.matchingShops, 4);

  // Media storage down: a clear message, nothing saved
  failStorage = true;
  const down = await admin('POST', '/admin/advertisements', form(fields(), poster));
  failStorage = false;
  assert.equal(down.status, 424);
  assert.match(down.json.message, /could not be stored, so nothing was saved/);
  assert.equal(await Advertisement.countDocuments(), 0);

  // A draft without media cannot be activated; nor one that reaches no shop
  const noMedia = await admin('POST', '/admin/advertisements', form(fields(), {}));
  assert.equal(noMedia.status, 201);
  assert.match((await admin('POST', `/admin/advertisements/${noMedia.data._id}/activate`)).json.message, /poster image or a video/);
  const nobody = await admin('POST', '/admin/advertisements', form(fields({ targetMode: 'LOCATIONS', targets: [{ district: 'Kurnool' }] }), poster));
  assert.match((await admin('POST', `/admin/advertisements/${nobody.data._id}/activate`)).json.message, /No shop matches/);

  const id = await makeAd({ targetMode: 'LOCATIONS', targets: [{ district: 'guntur', label: 'Guntur' }] }, { files: { ...poster, video: [MP4, 'clip.mp4', 'video/mp4'] } });
  const saved = await Advertisement.findById(id).lean();
  assert.equal(saved.status, 'ACTIVE');
  assert.equal(saved.targetedShopsAtActivation, 2);
  assert.ok(saved.image.url.includes('/advertisements/') && saved.video.url, 'files are in the media store, not the database');
  assert.deepEqual(saved.targetShopIds, [], 'a location advertisement carries no shop list');
  assert.ok(await AdminAuditLog.findOne({ action: 'ADVERTISEMENT_ACTIVATED', targetId: id }).lean());

  // Pause and end; an ended advertisement cannot be changed or restarted
  assert.equal((await admin('POST', `/admin/advertisements/${id}/pause`)).status, 200);
  assert.equal((await admin('POST', `/admin/advertisements/${id}/end`)).status, 200);
  assert.equal((await admin('PATCH', `/admin/advertisements/${id}`, form({ title: 'Changed' }))).status, 400);
  assert.equal((await admin('POST', `/admin/advertisements/${id}/activate`)).status, 400);
  const history = (await admin('GET', `/admin/advertisements/${id}/analytics`)).data.history.map((h) => h.action);
  assert.deepEqual(history, ['CREATED', 'ACTIVATED', 'PAUSED', 'ENDED']);
});

test('one popup per visit even with several campaigns; the same visit never gets a second; 30 minutes between popups', async () => {
  const s = await shop('Visitor', { district: 'Guntur' });
  const low = await makeAd({ title: 'Low A', priority: 3 });
  const high = await makeAd({ title: 'High', priority: 9 });
  const low2 = await makeAd({ title: 'Low B', priority: 3 });

  const v1 = visit();
  const first = await popup(s, v1);
  assert.equal(first.advertisement.id, high, 'highest priority first');
  assert.equal((await popup(s, v1)).advertisement.id, high, 'a refresh before it is displayed gives the same one, not another');
  assert.equal((await s.call('POST', `/promotions/${high}/view`, { via: 'POPUP' })).data.counted, true);
  assert.equal((await popup(s, v1)).advertisement, null, 'after it is displayed, the same visit gets nothing');

  const v2 = await popup(s, visit());
  assert.equal(v2.advertisement, null, 'a new visit within 30 minutes gets nothing');
  assert.equal(v2.reason, 'TOO_SOON');

  await backdateGap(s);
  const v3 = await popup(s, visit());
  assert.ok([low, low2].includes(v3.advertisement.id), 'the next visit after the gap gets a different one');
  assert.notEqual(v3.advertisement.id, high, 'a viewed advertisement never pops up again');
  // Closing without the server recording a view still stops it from coming back
  assert.equal((await s.call('POST', `/promotions/${v3.advertisement.id}/dismiss`)).data.counted, true);
  assert.equal((await s.call('POST', `/promotions/${v3.advertisement.id}/dismiss`)).data.counted, false, 'dismiss is recorded once');

  await backdateGap(s);
  const v4 = await popup(s, visit());
  assert.equal(v4.advertisement.id, [low, low2].find((x) => x !== v3.advertisement.id));
  await s.call('POST', `/promotions/${v4.advertisement.id}/view`);

  await backdateGap(s);
  assert.equal((await popup(s, visit())).reason, 'NONE_ELIGIBLE', 'everything seen: no popup');

  // A newly activated advertisement appears on a later visit
  const fresh = await makeAd({ title: 'New launch' });
  await backdateGap(s);
  assert.equal((await popup(s, visit())).advertisement.id, fresh);

  // Two tabs opening at the same moment: only one popup
  await makeAd({ title: 'Two tabs' });
  await backdateGap(s);
  const both = await Promise.all([popup(s, visit()), popup(s, visit())]);
  assert.equal(both.filter((r) => r.advertisement).length, 1);

  assert.equal((await s.call('POST', '/promotions/popup', { visitId: 'x' })).status, 400, 'a visit ID is required');
});

test('the same visit asking several times at once gets its popup (not "too soon"); other tabs at that moment get none', async () => {
  await shop('Anchor', { district: 'Guntur' }); // activation needs at least one matching shop
  const a = await makeAd({ title: 'Top', priority: 8 });
  await makeAd({ title: 'Second', priority: 8 });
  const consistent = (results, label) => {
    const ids = results.map((r) => r.advertisement?.id || null);
    assert.equal(new Set(ids).size, 1, `${label}: every request of one visit gets the same answer (${ids})`);
    return ids[0];
  };
  // A shop's first popup ever (the turn record is created) and later ones (the turn record is updated)
  for (let round = 0; round < 4; round += 1) {
    const s = await shop(`Burst ${round}`, { district: 'Guntur' });
    for (let later = 0; later < 3; later += 1) {
      if (later) await backdateGap(s);
      const v = visit();
      const got = consistent(await Promise.all([popup(s, v), popup(s, v), popup(s, v), popup(s, v)]), `round ${round}.${later}`);
      assert.ok(got, `round ${round}.${later}: the visit gets its popup`);
      assert.equal((await popup(s, v)).advertisement?.id, got, 'asking again later in the visit: the same one');
      assert.equal(await AdPopupGap.countDocuments({ userId: s.user._id, visitId: v }), 1, 'one turn, held by this visit');
    }
  }
  // Two visits (tabs) of one shop at the same moment, each asking more than once: exactly one visit gets it
  for (let round = 0; round < 4; round += 1) {
    const s = await shop(`Tabs ${round}`, { district: 'Guntur' });
    const [va, vb] = [visit(), visit()];
    const all = await Promise.all([popup(s, va), popup(s, vb), popup(s, va), popup(s, vb), popup(s, va)]);
    const ga = consistent([all[0], all[2], all[4]], `tab A ${round}`);
    const gb = consistent([all[1], all[3]], `tab B ${round}`);
    assert.equal([ga, gb].filter(Boolean).length, 1, `round ${round}: one popup between the two tabs`);
    assert.equal(await AdDelivery.countDocuments({ userId: s.user._id, popupGrantedAt: { $ne: null } }), 1);
  }
  assert.ok(await AdDelivery.exists({ adId: a }));
});

test("targeting uses the shop's saved place: districts, mandals and towns; shop lists; no place means All-shops only", async () => {
  const a = await shop('A', { district: 'Guntur', mandal: 'Tenali', town: 'Kollipara' });
  const b = await shop('B', { district: ' guntur. ', mandal: 'Mangalagiri' });
  const c = await shop('C', { district: 'Krishna', mandal: 'Gudivada' });
  const d = await shop('D', { district: 'Krishna', mandal: 'Machilipatnam' });
  const e = await shop('E');

  const guntur = await makeAd({ title: 'Guntur', targetMode: 'LOCATIONS', targets: [{ district: 'GUNTUR' }] });
  const gudivada = await makeAd({ title: 'Gudivada', targetMode: 'LOCATIONS', targets: [{ district: 'Krishna', mandal: 'Gudivada' }] });
  const kollipara = await makeAd({ title: 'Kollipara', targetMode: 'LOCATIONS', targets: [{ district: 'Guntur', mandal: 'Tenali', town: 'kollipara' }] });
  const multi = await makeAd({ title: 'Two districts', targetMode: 'LOCATIONS', targets: [{ district: 'Guntur', mandal: 'Mangalagiri' }, { district: 'Krishna' }] });
  const onlyA = await makeAd({ title: 'Only A', targetMode: 'SHOPS', targetShopIds: [String(a.user._id)] });
  const all = await makeAd({ title: 'Everyone' });

  const titles = async (s) => (await listed(s)).map((x) => x.title).sort();
  assert.deepEqual(await titles(a), ['Everyone', 'Guntur', 'Kollipara', 'Only A']);
  assert.deepEqual(await titles(b), ['Everyone', 'Guntur', 'Two districts']);
  assert.deepEqual(await titles(c), ['Everyone', 'Gudivada', 'Two districts']);
  assert.deepEqual(await titles(d), ['Everyone', 'Two districts']);
  assert.deepEqual(await titles(e), ['Everyone'], 'a shop without a district sees only All-shops advertisements');

  // A shop cannot reach an advertisement that does not target it, whatever it sends
  for (const id of [guntur, kollipara, onlyA]) {
    assert.equal((await d.call('POST', `/promotions/${id}/view`, { district: 'Guntur' })).status, 404);
    assert.equal((await d.call('POST', `/promotions/${id}/click`)).status, 404);
    assert.equal((await d.call('POST', `/promotions/${id}/dismiss`)).status, 404);
  }
  assert.equal((await b.call('POST', `/promotions/${gudivada}/view`)).status, 404);
  assert.equal((await e.call('POST', `/promotions/${multi}/view`)).status, 404);

  // Moving the shop (its own saved settings) moves what it sees
  await ShopSettings.updateOne({ userId: d.user._id }, { $set: { mandal: 'gudivada' } });
  assert.deepEqual(await titles(d), ['Everyone', 'Gudivada', 'Two districts']);
  assert.ok(all);
});

test('expired, paused, scheduled, draft and ended campaigns are never shown, listed or counted', async () => {
  const s = await shop('States', { district: 'Guntur' });
  const running = await makeAd({ title: 'Running' });
  const scheduled = await makeAd({ title: 'Scheduled', startAt: new Date(Date.now() + DAY).toISOString(), endAt: new Date(Date.now() + 9 * DAY).toISOString() });
  const paused = await makeAd({ title: 'Paused' });
  await admin('POST', `/admin/advertisements/${paused}/pause`);
  const ended = await makeAd({ title: 'Ended' });
  await admin('POST', `/admin/advertisements/${ended}/end`);
  const draft = await makeAd({ title: 'Draft' }, { activate: false });
  const expired = await makeAd({ title: 'Expired' });
  await Advertisement.updateOne({ _id: expired }, { $set: { endAt: new Date(Date.now() - 1000) } }); // its end date passed
  invalidateRunningAds(); // written straight to the database, not through the Admin Panel

  assert.deepEqual((await listed(s)).map((x) => x.title), ['Running']);
  assert.equal((await popup(s, visit())).advertisement.id, running);
  for (const id of [scheduled, paused, ended, draft, expired]) {
    assert.equal((await s.call('POST', `/promotions/${id}/view`)).status, 404);
    assert.equal((await s.call('POST', `/promotions/${id}/click`)).status, 404);
  }
  const list = await admin('GET', '/admin/advertisements');
  const status = Object.fromEntries(list.data.items.map((x) => [x.title, x.displayStatus]));
  assert.deepEqual(status, { Running: 'RUNNING', Scheduled: 'SCHEDULED', Paused: 'PAUSED', Ended: 'ENDED', Draft: 'DRAFT', Expired: 'EXPIRED' });
  assert.equal(await AdDelivery.countDocuments({ adId: { $ne: running } }), 0, 'nothing else was delivered');

  // Paused while a visit holds it: the same visit no longer gets it
  const v = visit();
  await backdateGap(s);
  await makeAd({ title: 'Will pause' });
  const held = await popup(s, v);
  await admin('POST', `/admin/advertisements/${held.advertisement.id}/pause`);
  assert.equal((await popup(s, v)).advertisement, null);
});

test('the Promotions section keeps every running advertisement; views and clicks count once per shop; figures by district', async () => {
  const a = await shop('Ravi', { district: 'Guntur' });
  const b = await shop('Sita', { district: 'Krishna' });
  const c = await shop('Gopal', { district: 'Krishna' });
  const one = await makeAd({ title: 'One', priority: 9 });
  const two = await makeAd({ title: 'Two', priority: 1, detailsUrl: 'https://advertiser.example.test/offer' });

  // A popup for one; the other stays reachable in the Promotions section
  assert.equal((await popup(a, visit())).advertisement.id, one);
  await a.call('POST', `/promotions/${one}/view`);
  const items = await listed(a);
  assert.deepEqual(items.map((x) => x.title).sort(), ['One', 'Two']);
  assert.equal(items.find((x) => x.id === one).viewed, true);
  assert.deepEqual(Object.keys(items[0]).sort(), ['companyName', 'description', 'detailsUrl', 'endAt', 'id', 'imageUrl', 'offerDetails', 'productName', 'startAt', 'title', 'videoUrl', 'viewed'], 'no figures or other shops in what a shop receives');

  // Repeated requests do not add views or clicks
  for (let i = 0; i < 3; i += 1) {
    await a.call('POST', `/promotions/${two}/view`, { via: 'PROMOTIONS' });
    await a.call('POST', `/promotions/${two}/click`, { via: 'PROMOTIONS' });
    await b.call('POST', `/promotions/${two}/click`);
  }
  const clicked = await b.call('POST', `/promotions/${two}/click`);
  assert.equal(clicked.data.counted, false);
  assert.equal(clicked.data.advertisement.detailsUrl, 'https://advertiser.example.test/offer');
  await listed(c); // delivered, not viewed

  const fig = (await admin('GET', `/admin/advertisements/${two}/analytics`)).data;
  assert.equal(fig.targetedNow, 3);
  assert.equal(fig.delivered, 3);
  assert.equal(fig.uniqueViews, 2, 'a click counts as seen; each shop once');
  assert.equal(fig.uniqueClicks, 2);
  assert.deepEqual(fig.byDistrict.map((r) => [r.district, r.delivered, r.views, r.clicks]).sort(), [['guntur', 1, 1, 1], ['krishna', 2, 1, 1]]);
  const oneFig = (await admin('GET', `/admin/advertisements/${one}/analytics`)).data;
  assert.equal(oneFig.popupsGiven, 1);
  assert.equal(oneFig.uniqueViews, 1);

  // Shop isolation: one shop's activity is not changed by another, nor visible to it
  assert.equal((await AdDelivery.findOne({ adId: two, userId: c.user._id }).lean()).viewedAt, null);
  assert.ok([401, 403].includes((await b.call('GET', `/admin/advertisements/${two}/analytics`)).status), 'a shop cannot read the figures');
});

test('a campaign limited to a number of shops stops taking new shops; the popup order is fixed and fair', async () => {
  const a = await shop('First', { district: 'Guntur' });
  const b = await shop('Second', { district: 'Guntur' });
  const limited = await makeAd({ title: 'Limited', maxShops: 1 });
  assert.equal((await popup(a, visit())).advertisement.id, limited);
  assert.equal((await popup(b, visit())).advertisement, null, 'the limit is reached');
  assert.deepEqual((await listed(b)).map((x) => x.id), []);
  assert.deepEqual((await listed(a)).map((x) => x.id), [limited], 'shops that already have it keep it');

  // Same priority: the campaign that has reached the smaller share of its shops goes first; then start date; then ID
  const ads = [
    { _id: 'b', priority: 5, targetedShopsAtActivation: 10, startAt: '2026-01-02' },
    { _id: 'a', priority: 5, targetedShopsAtActivation: 10, startAt: '2026-01-02' },
    { _id: 'c', priority: 5, targetedShopsAtActivation: 10, startAt: '2026-01-01' },
    { _id: 'd', priority: 5, targetedShopsAtActivation: 100, startAt: '2026-01-03' },
    { _id: 'e', priority: 7, targetedShopsAtActivation: 10, startAt: '2026-01-05' },
  ];
  const reached = new Map([['a', 1], ['b', 1], ['c', 5], ['d', 10], ['e', 9]]);
  assert.deepEqual(popupOrder(ads, reached).map((x) => x._id), ['e', 'a', 'b', 'd', 'c']);
  assert.deepEqual(popupOrder([...ads].reverse(), reached).map((x) => x._id), ['e', 'a', 'b', 'd', 'c'], 'same answer whatever the input order');
});

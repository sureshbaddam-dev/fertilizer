// Live and scheduled advertisement delivery: schedule rules, every scheduled time, daily limits, missed windows and
// their reasons, the 30-minute gap across all campaigns, several tabs and requests at once, busy shops, time zones,
// weekdays, expiry, pause, district targeting, and live delivery to a shop that already has VEDIXA open.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { User } = await import('../src/modules/auth/user.model.js');
const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { setMediaStorage } = await import('../src/modules/admin/services/mediaStorage.service.js');
const { Advertisement } = await import('../src/modules/promotions/models/advertisement.model.js');
const { AdDelivery } = await import('../src/modules/promotions/models/adDelivery.model.js');
const { AdPopupGap } = await import('../src/modules/promotions/models/adPopup.model.js');
const { AdOccurrence } = await import('../src/modules/promotions/models/adOccurrence.model.js');
const { setPromotionClock, invalidateRunningAds } = await import('../src/modules/promotions/services/promotion.service.js');
const { readSchedule, openOccurrence, localParts, runsOnSomeDay } = await import('../src/modules/promotions/services/adSchedule.js');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
setMediaStorage({
  async save(kind, file, folder) { return { url: `https://media.example.test/${folder}/${kind}/${Math.random()}`, publicId: '', format: 'png' }; },
  async remove() {},
});

let server; let superAdmin;
let seq = 0;
const DAY = 864e5;
const visit = () => `visit-${Date.now().toString(36)}-${(seq += 1)}`;

// Tomorrow (and the days after) in India, so every scheduled time is inside campaigns that started a minute ago
const DAY0 = localParts(new Date(Date.now() + DAY), 'Asia/Kolkata').date;
const dayPlus = (n) => new Date(Date.UTC(...DAY0.split('-').map((v, i) => Number(v) - (i === 1 ? 1 : 0))) + n * DAY).toISOString().slice(0, 10);
const ist = (hhmm, day = 0) => new Date(`${dayPlus(day)}T${hhmm}:00+05:30`);
let now = new Date();
const at = (hhmm, day = 0) => { now = ist(hhmm, day); };

const shop = async (name, place = {}) => {
  seq += 1;
  const user = await User.create({ ownerName: name, mobile: `95${String(seq).padStart(8, '0')}`, email: `sched${seq}@example.test`, emailVerified: true });
  await ShopSettings.create({ userId: user._id, shopName: `${name} Fertilizers`, district: place.district || '', mandal: '', village: '' });
  return { user, call: await server.signIn(user) };
};
const form = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  f.append('image', new Blob([PNG], { type: 'image/png' }), 'poster.png');
  return f;
};
const schedule = (extra = {}) => ({ timezone: 'Asia/Kolkata', slots: ['09:00', '13:00', '18:00'], windowMinutes: 60, dailyLimit: 3, weekdays: [1, 2, 3, 4, 5, 6, 7], ...extra });
const create = (extra = {}) => superAdmin('POST', '/admin/advertisements', form({
  title: 'Scheduled offer', companyName: 'Coromandel', startAt: new Date(Date.now() - 60e3).toISOString(),
  endAt: new Date(Date.now() + 7 * DAY).toISOString(), targetMode: 'ALL_SHOPS', ...extra,
}));
const makeAd = async (extra = {}, { activate = true } = {}) => {
  const res = await create(extra);
  assert.equal(res.status, 201, res.text);
  if (activate) assert.equal((await superAdmin('POST', `/admin/advertisements/${res.data._id}/activate`)).status, 200);
  return String(res.data._id);
};
const scheduled = (extra = {}, sched = {}) => makeAd({ deliveryMode: 'SCHEDULED', schedule: schedule(sched), ...extra });
const popup = async (s, v, body = {}) => {
  const res = await s.call('POST', '/promotions/popup', { visitId: v, ...body });
  assert.equal(res.status, 200, res.text);
  return res.data;
};
const viewIt = (s, ad) => s.call('POST', `/promotions/${ad.id}/view`, { via: 'POPUP', occurrenceKey: ad.occurrenceKey || '' });
const figures = async (id) => (await superAdmin('GET', `/admin/advertisements/${id}/analytics`)).data;

before(async () => {
  await connectTestDb();
  await Promise.all([AdDelivery.init(), AdPopupGap.init(), AdOccurrence.init()]);
  server = await startServer();
  superAdmin = await adminAs(server, 'super_admin', 81);
  setPromotionClock(() => now);
});
after(async () => { setPromotionClock(null); setMediaStorage(null); await server.close(); await closeTestDb(); });
beforeEach(async () => {
  now = new Date();
  await Promise.all([Advertisement.deleteMany({}), AdDelivery.deleteMany({}), AdPopupGap.deleteMany({}), AdOccurrence.deleteMany({})]);
  invalidateRunningAds();
  const shops = await User.find({ email: /@example\.test$/, role: 'owner' }, '_id').lean();
  await ShopSettings.deleteMany({ userId: { $in: shops.map((u) => u._id) } });
  await User.deleteMany({ _id: { $in: shops.map((u) => u._id) } });
  await shop('Anchor', { district: 'Guntur' }); // activation needs a matching shop
});

test('schedule rules: times, duplicates, 30-minute spacing, windows, daily limit, weekdays, time zone, dates', () => {
  const ok = readSchedule({ slots: ['18:00', '09:00', '13:00'], dailyLimit: 2 });
  assert.deepEqual(ok.schedule, { timezone: 'Asia/Kolkata', slots: ['09:00', '13:00', '18:00'], windowMinutes: 60, dailyLimit: 2, weekdays: [1, 2, 3, 4, 5, 6, 7] });
  assert.equal(readSchedule({ slots: ['09:00'] }).schedule.dailyLimit, 1, 'the daily limit defaults to the number of times');
  const err = (raw) => readSchedule(raw).error;
  assert.match(err({ slots: [] }), /at least one time/);
  assert.match(err({ slots: ['9:00'] }), /not a time/);
  assert.match(err({ slots: ['24:00'] }), /not a time/);
  assert.match(err({ slots: ['09:00', '09:00'] }), /listed twice/);
  assert.match(err({ slots: ['09:00', '09:20'] }), /at least 30 minutes apart.*09:00 and 09:20 are 20/);
  assert.match(err({ slots: ['23:50', '00:10'] }), /at least 30 minutes apart/, 'also across midnight');
  assert.match(err({ slots: ['09:00', '09:45'], windowMinutes: 60 }), /at most 45 minutes/);
  assert.equal(readSchedule({ slots: ['09:00', '09:45'], windowMinutes: 45 }).error, undefined);
  assert.match(err({ slots: ['09:00'], windowMinutes: 10 }), /from 15 to 180/);
  assert.match(err({ slots: ['09:00'], windowMinutes: 200 }), /from 15 to 180/);
  assert.match(err({ slots: ['09:00', '13:00'], dailyLimit: 3 }), /cannot be more than the number of times/);
  assert.match(err({ slots: ['09:00'], dailyLimit: 0 }), /at least 1/);
  assert.match(err({ slots: ['09:00'], weekdays: [] }), /at least one day/);
  assert.match(err({ slots: ['09:00'], weekdays: [8] }), /not valid/);
  assert.match(err({ slots: ['09:00'], timezone: 'Mars/Base' }), /valid time zone/);
  assert.match(err({ slots: Array.from({ length: 13 }, (_, i) => `${String(i).padStart(2, '0')}:00`) }), /at most 12/);

  const s = readSchedule({ slots: ['09:00', '23:30'], windowMinutes: 60 }).schedule;
  assert.equal(openOccurrence(s, ist('08:59')), null);
  const o = openOccurrence(s, ist('09:00'));
  assert.equal(o.key, `${dayPlus(0)}@09:00`);
  assert.equal(o.closesAt.getTime(), ist('10:00').getTime());
  assert.equal(openOccurrence(s, ist('09:59')).key, `${dayPlus(0)}@09:00`);
  assert.equal(openOccurrence(s, ist('10:00')), null, 'never after its window');
  assert.equal(openOccurrence(s, ist('00:15', 1)).key, `${dayPlus(0)}@23:30`, 'a window past midnight belongs to the day it started');

  const wd = localParts(ist('12:00'), 'Asia/Kolkata').weekday;
  const others = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== wd);
  assert.equal(openOccurrence({ ...s, weekdays: others }, ist('09:10')), null, 'not on an unchosen weekday');
  assert.equal(openOccurrence({ ...s, weekdays: others }, ist('00:15', 1)), null, 'past midnight: the day it started counts');

  // 09:00 in Dubai is 10:30 in India
  const dubai = readSchedule({ slots: ['09:00'], timezone: 'Asia/Dubai', windowMinutes: 30 }).schedule;
  assert.equal(openOccurrence(dubai, ist('09:10')), null);
  assert.equal(openOccurrence(dubai, ist('10:35')).key, `${dayPlus(0)}@09:00`);

  assert.equal(runsOnSomeDay({ ...s, weekdays: [wd] }, ist('08:00'), ist('20:00')), true);
  assert.equal(runsOnSomeDay({ ...s, weekdays: others }, ist('08:00'), ist('20:00')), false);
});

test('admin: schedules are checked and saved; old campaigns stay once per shop; a running campaign keeps its mode', async () => {
  const bad = await create({ deliveryMode: 'SCHEDULED', schedule: schedule({ slots: ['09:00', '09:10'] }) });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /30 minutes apart/);
  assert.match((await create({ deliveryMode: 'SCHEDULED', schedule: schedule({ dailyLimit: 5 }) })).text, /daily limit/);
  assert.match((await create({ deliveryMode: 'SCHEDULED' })).text, /Add (at least one time|the times)/);
  assert.equal((await create({ deliveryMode: 'WEEKLY' })).status, 400);
  const wd = localParts(new Date(), 'Asia/Kolkata').weekday;
  const shortRun = await create({
    deliveryMode: 'SCHEDULED', schedule: schedule({ weekdays: [(wd % 7) + 1] }),
    startAt: new Date(Date.now() + 60e3).toISOString(), endAt: new Date(Date.now() + 3600e3).toISOString(),
  });
  assert.match(shortRun.text, /none of the chosen days/);

  const id = await scheduled({}, { slots: ['18:00', '09:00'], dailyLimit: 2 });
  const saved = (await superAdmin('GET', `/admin/advertisements/${id}`)).data;
  assert.equal(saved.deliveryMode, 'SCHEDULED');
  assert.deepEqual(saved.schedule.slots, ['09:00', '18:00']);
  assert.equal((await superAdmin('PATCH', `/admin/advertisements/${id}`, form({ deliveryMode: 'ONCE' }))).status, 400, 'pause first');
  assert.equal((await superAdmin('POST', `/admin/advertisements/${id}/pause`)).status, 200);
  assert.equal((await superAdmin('PATCH', `/admin/advertisements/${id}`, form({ deliveryMode: 'ONCE' }))).status, 200);
  assert.equal((await superAdmin('GET', `/admin/advertisements/${id}`)).data.deliveryMode, 'ONCE');

  // A campaign saved before scheduling existed (no deliveryMode, no schedule): once per shop
  const legacy = await Advertisement.collection.insertOne({
    title: 'Older campaign', companyName: 'IFFCO', description: '', productName: '', offerDetails: '', detailsUrl: '',
    image: { url: 'https://media.example.test/old.png', publicId: '', format: 'png', bytes: 1, originalName: 'old.png' }, video: null,
    startAt: new Date(Date.now() - DAY), endAt: new Date(Date.now() + DAY), priority: 5, maxShops: 0,
    targetMode: 'ALL_SHOPS', targets: [], targetShopIds: [], status: 'ACTIVE', targetedShopsAtActivation: 1, history: [],
    createdAt: new Date(), updatedAt: new Date(),
  });
  invalidateRunningAds();
  assert.equal((await superAdmin('GET', `/admin/advertisements/${legacy.insertedId}`)).data.deliveryMode, 'ONCE');
  const s = await shop('Legacy');
  const v = visit();
  const got = await popup(s, v);
  assert.equal(got.advertisement.id, String(legacy.insertedId));
  assert.equal(got.advertisement.occurrenceKey, undefined, 'a once-per-shop popup has no scheduled time');
  await viewIt(s, got.advertisement);
  now = new Date(Date.now() + 2 * 3600e3);
  assert.equal((await popup(s, visit())).advertisement, null, 'once per shop: never again after it was displayed');
});

test('live: a campaign activated while the shop already has VEDIXA open reaches it on the next check, without signing in again', async () => {
  const s = await shop('Live');
  const tab = visit();
  assert.equal((await popup(s, tab)).reason, 'NONE_ELIGIBLE');
  const id = await makeAd({ title: 'Just activated' });
  const got = await popup(s, tab); // the same tab, the same session
  assert.equal(got.advertisement.id, id);
  assert.equal((await popup(s, tab)).advertisement.id, id, 'asking again before it is displayed: the same popup');
  await viewIt(s, got.advertisement);
  assert.equal((await popup(s, tab)).advertisement, null);

  // Paused or ended while open: the next check gets nothing
  const two = await makeAd({ title: 'Paused soon' });
  assert.equal((await superAdmin('POST', `/admin/advertisements/${two}/pause`)).status, 200);
  now = new Date(Date.now() + 31 * 60e3);
  assert.equal((await popup(s, tab)).advertisement, null);
});

test('every scheduled time pops up once, only inside its window, with the window time left; the next day starts again', async () => {
  const id = await scheduled();
  const s = await shop('Daily');
  const tab = visit();
  at('08:59');
  assert.equal((await popup(s, tab)).advertisement, null, 'not before 09:00');
  at('09:05');
  const a = (await popup(s, tab)).advertisement;
  assert.equal(a.id, id);
  assert.equal(a.occurrenceKey, `${dayPlus(0)}@09:00`);
  assert.equal(a.msLeftInWindow, 55 * 60e3);
  assert.equal((await popup(s, tab)).advertisement.occurrenceKey, a.occurrenceKey, 'a refresh before it is displayed: the same one');
  await viewIt(s, a);
  at('09:50');
  assert.equal((await popup(s, visit())).advertisement, null, 'the 09:00 time was used; a new tab gets nothing');
  for (const [time, key] of [['13:10', '13:00'], ['18:59', '18:00']]) {
    at(time);
    const b = (await popup(s, tab)).advertisement;
    assert.equal(b?.occurrenceKey, `${dayPlus(0)}@${key}`, `${time}`);
    await viewIt(s, b);
  }
  at('19:00');
  assert.equal((await popup(s, tab)).advertisement, null);
  at('09:01', 1);
  assert.equal((await popup(s, tab)).advertisement.occurrenceKey, `${dayPlus(1)}@09:00`, 'the next day');

  const f = await figures(id);
  assert.equal(f.deliveryMode, 'SCHEDULED');
  assert.equal(f.scheduledTimes.totals.shown, 4);
  assert.equal(f.scheduledTimes.totals.viewed, 3);
  assert.equal(f.uniqueViews, 1, 'the per-shop figures still count a shop once');
});

test('the daily limit per shop and campaign: the time after the limit is recorded as missed (DAILY_LIMIT)', async () => {
  const id = await scheduled({}, { dailyLimit: 2 });
  const s = await shop('Limited');
  const other = await shop('Other shop');
  const tab = visit();
  for (const t of ['09:05', '13:05']) {
    at(t);
    await viewIt(s, (await popup(s, tab)).advertisement);
  }
  at('18:05');
  assert.equal((await popup(s, tab)).advertisement, null);
  assert.equal((await popup(s, tab)).advertisement, null, 'asking again changes nothing');
  assert.ok((await popup(other, visit())).advertisement, 'counted separately for each shop');
  const row = await AdOccurrence.findOne({ userId: s.user._id, occurrenceKey: `${dayPlus(0)}@18:00` }).lean();
  assert.deepEqual([row.status, row.reason], ['MISSED', 'DAILY_LIMIT']);
  const f = (await figures(id)).scheduledTimes;
  assert.equal(f.totals.missedDailyLimit, 1);
  assert.deepEqual(f.missedByReason.find((r) => r.reason === 'DAILY_LIMIT').count, 1);
  at('09:05', 1);
  assert.ok((await popup(s, tab)).advertisement, 'the limit is per day');
});

test('a shop that comes online during a window gets it; after the window it never comes as a catch-up', async () => {
  await scheduled({}, { slots: ['09:00'], dailyLimit: 1 });
  const early = await shop('Back at 09:45');
  const late = await shop('Back at 10:05');
  at('09:45');
  assert.ok((await popup(early, visit())).advertisement, 'inside the window');
  at('10:05');
  assert.equal((await popup(late, visit())).advertisement, null, 'the window closed at 10:00');
  assert.equal(await AdOccurrence.countDocuments({ userId: late.user._id }), 0, 'a shop that was offline has no row');
});

test('the 30-minute gap applies across all campaigns: a due time waits and shows later in its window, or is missed (GAP)', async () => {
  const once = await makeAd({ title: 'Once, high priority', priority: 9 });
  const short = await scheduled({ title: 'Short window' }, { slots: ['09:00'], windowMinutes: 20, dailyLimit: 1 });
  const long = await scheduled({ title: 'Long window' }, { slots: ['09:00'], windowMinutes: 60, dailyLimit: 1 });
  const s = await shop('Busy shop');
  const tab = visit();
  at('09:05');
  const first = (await popup(s, tab)).advertisement;
  assert.equal(first.id, once, 'higher priority first');
  await viewIt(s, first);
  at('09:15');
  assert.equal((await popup(s, tab)).reason, 'TOO_SOON');
  const waiting = await AdOccurrence.find({ userId: s.user._id }).lean();
  assert.deepEqual(waiting.map((r) => [r.status, r.reason]), [['PENDING', 'GAP'], ['PENDING', 'GAP']]);
  at('09:36');
  const later = (await popup(s, tab)).advertisement;
  assert.equal(later.id, long, 'shown after the gap, inside its window: not discarded');
  const fs = (await figures(short)).scheduledTimes;
  assert.equal(fs.totals.missedGap, 1, 'its window closed during the gap: missed, with the reason');
  assert.equal(fs.totals.shown, 0);
  assert.equal((await figures(long)).scheduledTimes.totals.shown, 1);
});

test('several campaigns due at once: one popup; the window closing sooner goes first at equal priority', async () => {
  const soon = await scheduled({ title: 'Closes 09:30' }, { slots: ['09:00'], windowMinutes: 30, dailyLimit: 1 });
  await scheduled({ title: 'Closes 10:00' }, { slots: ['09:00'], windowMinutes: 60, dailyLimit: 1 });
  const s = await shop('Two due');
  at('09:10');
  const got = await Promise.all([popup(s, visit()), popup(s, visit()), popup(s, visit())]);
  assert.equal(got.filter((r) => r.advertisement).length, 1, 'one popup at a time');
  assert.equal(got.find((r) => r.advertisement).advertisement.id, soon);
});

test('several tabs and requests at once never use more than one scheduled time or turn', async () => {
  const id = await scheduled({}, { slots: ['09:00'], dailyLimit: 1 });
  at('09:02');
  for (let round = 0; round < 5; round += 1) {
    const s = await shop(`Tabs ${round}`);
    const [a, b, c] = [visit(), visit(), visit()];
    const all = await Promise.all([popup(s, a), popup(s, b), popup(s, c), popup(s, a), popup(s, b), popup(s, a)]);
    const winners = new Set(all.map((r, i) => (r.advertisement ? [a, b, c, a, b, a][i] : null)).filter(Boolean));
    assert.equal(winners.size, 1, `round ${round}: exactly one tab gets it`);
    for (const r of all.filter((x) => x.advertisement)) assert.equal(r.advertisement.id, id);
    assert.equal(await AdOccurrence.countDocuments({ userId: s.user._id }), 1, 'one row for the time');
    assert.equal(await AdOccurrence.countDocuments({ userId: s.user._id, status: 'GRANTED' }), 1);
    assert.equal(await AdPopupGap.countDocuments({ userId: s.user._id }), 1);
  }
});

test('a busy shop (billing open, unsaved work, payment) gets nothing and keeps its turn; busy for the whole window = missed (SHOP_BUSY)', async () => {
  const id = await scheduled({}, { slots: ['09:00', '13:00'], dailyLimit: 2 });
  const s = await shop('Billing');
  const tab = visit();
  at('09:10');
  assert.equal((await popup(s, tab, { canShow: false })).reason, 'SHOP_BUSY');
  assert.equal(await AdPopupGap.countDocuments({ userId: s.user._id }), 0, 'no turn used');
  at('09:20');
  assert.ok((await popup(s, tab)).advertisement, 'shown once the shop is free, inside the window');
  at('13:05');
  await popup(s, tab, { canShow: false });
  at('14:05');
  assert.equal((await popup(s, tab)).advertisement, null);
  const f = (await figures(id)).scheduledTimes;
  assert.equal(f.totals.missedShopBusy, 1);
  assert.equal(f.totals.shown, 1);
  assert.equal(f.byTime.find((r) => r.slot === '13:00').missedShopBusy, 1);
});

test('weekdays, time zones, start and end dates and pause are enforced', async () => {
  const wd = localParts(ist('12:00'), 'Asia/Kolkata').weekday;
  await scheduled({ title: 'Not today' }, { weekdays: [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== wd) });
  const dubai = await scheduled({ title: 'Dubai' }, { slots: ['09:00'], timezone: 'Asia/Dubai', windowMinutes: 30, dailyLimit: 1 });
  const s = await shop('Zones');
  at('09:10');
  assert.equal((await popup(s, visit())).advertisement, null, 'not on an unchosen day; Dubai 09:00 is 10:30 here');
  at('10:40');
  assert.equal((await popup(s, visit())).advertisement.id, dubai);

  const paused = await scheduled({ title: 'Paused' }, { slots: ['13:00'], dailyLimit: 1 });
  assert.equal((await superAdmin('POST', `/admin/advertisements/${paused}/pause`)).status, 200);
  at('13:10');
  assert.equal((await popup(s, visit())).advertisement, null, 'paused');

  await scheduled({ title: 'Expired' }, { slots: ['18:00'], dailyLimit: 1 });
  at('18:10', 8); // after its end date
  assert.equal((await popup(s, visit())).advertisement, null, 'expired');
});

test('district targeting and the analytics for views, clicks and closes per scheduled time', async () => {
  const id = await scheduled({ targetMode: 'LOCATIONS', targets: [{ district: 'Guntur' }] }, { slots: ['09:00'], dailyLimit: 1 });
  const guntur = await shop('Guntur shop', { district: 'Guntur' });
  const krishna = await shop('Krishna shop', { district: 'Krishna' });
  at('09:05');
  assert.equal((await popup(krishna, visit())).advertisement, null, 'another district');
  const ad = (await popup(guntur, visit())).advertisement;
  assert.equal(ad.id, id);
  await viewIt(guntur, ad);
  await guntur.call('POST', `/promotions/${id}/click`, { via: 'POPUP', occurrenceKey: ad.occurrenceKey });
  await guntur.call('POST', `/promotions/${id}/dismiss`, { occurrenceKey: ad.occurrenceKey });
  const row = await AdOccurrence.findOne({ userId: guntur.user._id }).lean();
  assert.equal(row.status, 'VIEWED');
  assert.ok(row.clickedAt && row.dismissedAt);
  assert.equal(row.district, 'guntur');
  const f = await figures(id);
  assert.deepEqual([f.scheduledTimes.totals.viewed, f.scheduledTimes.totals.clicked, f.scheduledTimes.totals.dismissed], [1, 1, 1]);
  assert.equal(f.uniqueClicks, 1);
  assert.deepEqual(f.byDistrict.map((r) => r.district), ['guntur']);
  // Another shop cannot record activity for this shop's time
  assert.equal((await krishna.call('POST', `/promotions/${id}/view`, { occurrenceKey: ad.occurrenceKey })).status, 404);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { User } = await import('../src/modules/auth/user.model.js');
const { UserSubscription } = await import('../src/modules/subscription/userSubscription.model.js');
const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { AdminNotification } = await import('../src/modules/admin/models/adminNotification.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { setNotificationMediaStorage } = await import('../src/modules/admin/services/adminNotification.service.js');
const { dashboardService } = await import('../src/modules/dashboard/services/dashboard.service.js');

// Small files with the real first bytes of each format
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 2)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm'), Buffer.alloc(48, 3)]);

const stored = [];
const removed = [];
let failStorage = false;
const stubStorage = {
  async save(kind, file) {
    if (failStorage) throw new Error('storage offline');
    const url = `https://media.example.test/${kind}/${stored.length}-${file.originalname}`;
    stored.push({ kind, url, size: file.size });
    return { url, publicId: `stub/${kind}/${stored.length}`, format: file.originalname.split('.').pop() };
  },
  async remove(kind, publicId) { removed.push({ kind, publicId }); },
};

let server;
let superAdmin; let admin; let support; let finance;
const shops = {};

before(async () => {
  await connectTestDb();
  setNotificationMediaStorage(stubStorage);
  await AdminNotification.init(); // the unique request-id index must exist before the double-click test
  server = await startServer();
  superAdmin = await adminAs(server, 'super_admin', 71);
  admin = await adminAs(server, 'admin', 72);
  support = await adminAs(server, 'support_admin', 73);
  finance = await adminAs(server, 'finance_admin', 74);
  const now = Date.now();
  const make = async (key, ownerName, mobile, email, shopName, sub) => {
    const user = await User.create({ ownerName, mobile, email, emailVerified: true });
    await ShopSettings.create({ userId: user._id, shopName });
    if (sub) await UserSubscription.create({ userId: user._id, planCode: 'T', planName: 'Test', subscriptionType: 'PAID', ...sub });
    shops[key] = user;
  };
  await make('active', 'Anil Reddy', '9876543210', 'anil@example.test', 'Sri Lakshmi Fertilizers', { status: 'ACTIVE', expiryDate: new Date(now + 60 * 864e5) });
  await make('expiring', 'Bhanu Prakash', '9123456780', 'bhanu@example.test', 'Bhanu Agro Centre', { status: 'ACTIVE', expiryDate: new Date(now + 3 * 864e5) });
  await make('expired', 'Chandra Sekhar', '9988776655', 'chandra@example.test', 'Chandra Seeds', { status: 'EXPIRED', expiryDate: new Date(now - 5 * 864e5) });
});
after(async () => { setNotificationMediaStorage(null); await server.close(); await closeTestDb(); });

const form = (fields, files = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
  for (const [name, [buffer, filename, type]] of Object.entries(files)) f.append(name, new Blob([buffer], { type }), filename);
  return f;
};
const base = { title: 'Kharif offer', message: 'Ten percent off this week.', notificationType: 'PROMOTIONAL', targetAudience: 'ALL_USERS', sendPush: 'false' };
// What a shop's notification bell lists (the service behind GET /dashboard/notifications, which also needs an
// active subscription, so an expired shop is read here directly)
const inboxOf = async (user) => (await dashboardService.getNotifications(user._id)).notifications.filter((n) => n.id.startsWith('admin-'));
const inboxOverApi = async (user) => {
  const res = await (await server.signIn(user))('GET', '/dashboard/notifications');
  assert.equal(res.status, 200, res.text);
  return res.data.notifications.filter((n) => n.id.startsWith('admin-'));
};

test('audiences pick the right shops, and admins never count as shops', async () => {
  const send = async (targetAudience) => {
    const res = await superAdmin('POST', '/admin/notifications/send', { ...base, notificationType: 'SYSTEM_ANNOUNCEMENT', title: `To ${targetAudience}`, targetAudience, sendPush: false });
    assert.equal(res.status, 201, res.text);
    return res.data.notification;
  };
  assert.equal((await send('ALL_USERS')).deliveredCount, 3, 'three shops; the four admin accounts are not shops');
  const active = await send('ACTIVE_SUBSCRIBERS');
  assert.equal(active.deliveredCount, 2);
  assert.equal((await send('EXPIRING_SOON')).deliveredCount, 1);
  const expired = await AdminNotification.findById((await send('EXPIRED_SUBSCRIPTIONS'))._id).lean();
  assert.deepEqual(expired.targetUserIds.map(String), [String(shops.expired._id)]);
});

test('text-only broadcast reaches every shop inbox, without attachments', async () => {
  const res = await admin('POST', '/admin/notifications/send', { ...base, notificationType: 'MAINTENANCE', title: 'Maintenance tonight', sendPush: false });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(res.data.notification.attachments, []);
  for (const shop of Object.values(shops)) {
    const n = (await inboxOf(shop)).find((x) => x.title === 'Maintenance tonight');
    assert.ok(n, `${shop.ownerName} received it`);
    assert.deepEqual(n.attachments, []);
  }
});

test('promotional image, video, and image plus video are stored as addresses only and shown in the inbox', async () => {
  const cases = [
    ['Image offer', { image: [PNG, 'offer.png', 'image/png'] }, ['image']],
    ['Video offer', { video: [MP4, 'offer.mp4', 'video/mp4'] }, ['video']],
    ['Both offer', { image: [PNG, 'offer.png', 'image/png'], video: [WEBM, 'clip.webm', 'video/webm'] }, ['image', 'video']],
  ];
  for (const [title, files, kinds] of cases) {
    const res = await superAdmin('POST', '/admin/notifications/send', form({ ...base, title }, files));
    assert.equal(res.status, 201, res.text);
    const sent = res.data.notification;
    assert.deepEqual(sent.attachments.map((a) => a.kind), kinds);
    for (const a of sent.attachments) assert.match(a.url, /^https:\/\/media\.example\.test\//);
    const saved = await AdminNotification.findById(sent._id).lean();
    assert.ok(saved.attachments.every((a) => !('buffer' in a) && a.bytes > 0), 'no file bytes in MongoDB');
    const inbox = (await inboxOverApi(shops.active)).find((n) => n.title === title);
    assert.deepEqual(inbox.attachments.map((a) => a.kind), kinds);
  }
});

test('an individual notification reaches only the selected shop', async () => {
  const pick = await admin('GET', '/admin/notifications/recipients?search=98765%2043210');
  assert.equal(pick.status, 200, pick.text);
  assert.deepEqual(pick.data.items.map((s) => s.shopId), [String(shops.active._id)], 'found by mobile with a space in it');
  assert.equal(pick.data.items[0].shopName, 'Sri Lakshmi Fertilizers');

  const res = await admin('POST', '/admin/notifications/send', form(
    { ...base, title: 'Just for Anil', targetAudience: 'SPECIFIC_USER', targetUserId: pick.data.items[0].shopId },
    { image: [PNG, 'personal.png', 'image/png'] }
  ));
  assert.equal(res.status, 201, res.text);
  assert.equal(res.data.notification.deliveredCount, 1);
  assert.equal(res.data.notification.recipient.shopName, 'Sri Lakshmi Fertilizers');
  assert.ok((await inboxOf(shops.active)).some((n) => n.title === 'Just for Anil'));
  assert.ok(!(await inboxOf(shops.expiring)).some((n) => n.title === 'Just for Anil'), 'other shops do not get it');
  assert.ok(!(await inboxOf(shops.expired)).some((n) => n.title === 'Just for Anil'));

  const audit = await AdminAuditLog.findOne({ action: 'SEND_NOTIFICATION_SINGLE_USER', targetId: String(shops.active._id) }).lean();
  assert.ok(audit, 'audit log entry');
  assert.match(audit.details, /with image/);
});

test('wrong requests are refused and send nothing', async () => {
  const before = await AdminNotification.countDocuments();
  const refused = async (body, pattern) => {
    const res = await superAdmin('POST', '/admin/notifications/send', body);
    assert.equal(res.status, 400, res.text);
    assert.match(res.json.message, pattern);
  };
  await refused(form({ ...base, notificationType: 'MAINTENANCE' }, { image: [PNG, 'x.png', 'image/png'] }), /only be attached to a Promotional Offer/);
  await refused(form(base, { image: [Buffer.from('not really an image at all'), 'x.png', 'image/png'] }), /not a real JPG, PNG or WEBP/);
  await refused(form(base, { image: [PNG, 'x.gif', 'image/gif'] }), /JPG, JPEG, PNG or WEBP/);
  await refused(form(base, { video: [PNG, 'x.mp4', 'video/mp4'] }), /not a real MP4 or WEBM/);
  await refused(form(base, { video: [MP4, 'x.mov', 'video/quicktime'] }), /MP4 or WEBM/);
  await refused(form(base, { image: [Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]), 'big.png', 'image/png'] }), /larger than 5 MB/);
  await refused({ ...base, targetUserId: String(shops.active._id) }, /not "Individual user"/);
  await refused({ ...base, targetAudience: 'SPECIFIC_USER' }, /Select the shop/);
  await refused({ ...base, targetAudience: 'SPECIFIC_USER', targetUserId: String(admin.user._id) }, /Select the shop/);
  await refused({ ...base, targetAudience: 'SPECIFIC_USER', targetUserIds: [String(shops.active._id), String(shops.expired._id)] }, /exactly one shop/);
  await refused({ ...base, title: '' }, /title/);
  assert.equal(await AdminNotification.countDocuments(), before);
});

test('a repeated click with the same request id sends once', async () => {
  const body = { ...base, notificationType: 'SYSTEM_ANNOUNCEMENT', title: 'Sent once', clientRequestId: 'req-abc-123', sendPush: false };
  const [a, b] = await Promise.all([admin('POST', '/admin/notifications/send', body), admin('POST', '/admin/notifications/send', body)]);
  assert.ok([a.status, b.status].includes(201), a.text + b.text);
  assert.equal(String(a.data.notification._id), String(b.data.notification._id));
  assert.equal(await AdminNotification.countDocuments({ title: 'Sent once' }), 1);
});

test('when media storage is unavailable nothing is sent and the admin is told', async () => {
  failStorage = true;
  try {
    const res = await superAdmin('POST', '/admin/notifications/send', form({ ...base, title: 'Storage down' }, { image: [PNG, 'x.png', 'image/png'] }));
    assert.equal(res.status, 424, res.text);
    assert.match(res.json.message, /could not be stored, so nothing was sent/);
    assert.equal(await AdminNotification.countDocuments({ title: 'Storage down' }), 0);
  } finally {
    failStorage = false;
  }
});

test('only super admins and admins send; history pages show target, category, media and sender', async () => {
  for (const caller of [support, finance]) {
    assert.equal((await caller('POST', '/admin/notifications/send', base)).status, 403);
    assert.equal((await caller('GET', '/admin/notifications/recipients?search=a')).status, 403);
  }
  const page1 = await support('GET', '/admin/notifications/history?page=1&limit=3');
  assert.equal(page1.status, 200, page1.text);
  assert.equal(page1.data.items.length, 3);
  assert.ok(page1.data.total > 3);
  const all = await admin('GET', '/admin/notifications/history?limit=50');
  const both = all.data.items.find((n) => n.title === 'Both offer');
  assert.deepEqual(both.attachments.map((a) => a.kind), ['image', 'video']);
  assert.equal(both.notificationType, 'PROMOTIONAL');
  assert.equal(both.audienceLabel, 'All users');
  assert.ok(both.sentByAdminName && both.createdAt);
  const single = all.data.items.find((n) => n.title === 'Just for Anil');
  assert.equal(single.recipient.mobile, '9876543210');
  assert.ok(!('targetUserIds' in single) && !('clientRequestId' in single));
});

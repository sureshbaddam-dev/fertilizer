import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { Announcement } = await import('../src/modules/admin/models/announcement.model.js');
const { AdminNotification } = await import('../src/modules/admin/models/adminNotification.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { announcementService } = await import('../src/modules/admin/services/announcement.service.js');
const { pushNotificationService } = await import('../src/modules/notifications/services/pushNotification.service.js');
const { User } = await import('../src/modules/auth/user.model.js');

let server;
const pushes = [];
before(async () => {
  await connectTestDb();
  server = await startServer();
  // No real push service in tests: record what would be sent
  pushNotificationService.sendPushToAudience = async (audience, ids, payload) => { pushes.push({ audience, ids: ids.map(String), payload }); };
});
after(async () => { await server.close(); await closeTestDb(); });

let n = 0;
const shop = () => { n += 1; return User.create({ ownerName: `Ann Shop ${n}`, mobile: `5${String(n).padStart(9, '0')}`, email: `ann${n}@example.test` }); };
const bell = async (caller) => (await caller('GET', '/dashboard/notifications')).data;
const bellItems = (data) => (Array.isArray(data) ? data : data?.notifications || []).filter((x) => String(x.id).startsWith('admin-'));

test('announcements: drafts, publish to all or selected shops, read status, unpublish, schedule, roles', async () => {
  const admin = await adminAs(server, 'admin', 51);
  const finance = await adminAs(server, 'finance_admin', 52);
  const [a, b, c] = [await shop(), await shop(), await shop()];
  const [asA, asB, asC] = [await server.signIn(a), await server.signIn(b), await server.signIn(c)];

  assert.equal((await finance('GET', '/admin/announcements')).status, 403);
  assert.equal((await finance('POST', '/admin/announcements', { title: 'x', message: 'y' })).status, 403);

  // Validation
  for (const [body, msg] of [
    [{ message: 'm' }, /Title is required/],
    [{ title: 't', message: 'm', audience: 'SELECTED' }, /at least one shop/],
    [{ title: 't', message: 'm', audience: 'SELECTED', targetUserIds: [String(admin.user._id)] }, /does not exist/],
    [{ title: 't', message: 'm', category: 'SPAM' }, /Unknown category/],
    [{ title: 't', message: 'm', scheduledAt: '2020-01-01T00:00:00Z' }, /at least one minute ahead/],
  ]) {
    const res = await admin('POST', '/admin/announcements', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.message, msg);
  }

  // A draft reaches nobody until it is published
  const draft = await admin('POST', '/admin/announcements', { title: 'Maintenance tonight', message: 'Billing is offline 11 pm to 12 am.', category: 'MAINTENANCE' });
  assert.equal(draft.status, 201, draft.text);
  const id = draft.data.announcement._id;
  assert.equal(draft.data.announcement.status, 'DRAFT');
  assert.equal(bellItems(await bell(asA)).length, 0);

  const pub = await admin('POST', `/admin/announcements/${id}/publish`);
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.data.announcement.status, 'PUBLISHED');
  assert.ok(pub.data.announcement.recipientCount >= 3);
  assert.equal((await admin('POST', `/admin/announcements/${id}/publish`)).status, 400, 'publishing twice is refused');
  assert.equal(await AdminNotification.countDocuments({ title: 'Maintenance tonight' }), 1);
  assert.equal(pushes.at(-1).audience, 'ALL_USERS');
  assert.equal(pushes.at(-1).payload.title, 'Maintenance tonight');

  // Every shop sees it; reading it is recorded on the server and counted once per shop
  const itemA = bellItems(await bell(asA))[0];
  assert.equal(itemA.title, 'Maintenance tonight');
  assert.equal(itemA.read, false);
  assert.equal((await asA('POST', '/notifications/admin-read', { ids: [itemA.id] })).status, 200);
  await asA('POST', '/notifications/admin-read', { ids: [itemA.id] });
  await asB('POST', '/notifications/admin-read', { ids: [itemA.id, 'admin-not-an-id', 'admin-000000000000000000000000'] });
  assert.equal(bellItems(await bell(asA))[0].read, true, 'read on one device shows read on the others');
  assert.equal((await admin('GET', `/admin/announcements/${id}`)).data.announcement.readCount, 2);
  assert.equal((await admin('PATCH', `/admin/announcements/${id}`, { title: 'Changed' })).status, 400, 'unpublish before editing');

  // Selected shops only: other shops do not see it and cannot mark it read
  const sel = await admin('POST', '/admin/announcements', { title: 'Your plan', message: 'Renew soon', audience: 'SELECTED', targetUserIds: [String(b._id)] });
  const selId = sel.data.announcement._id;
  await admin('POST', `/admin/announcements/${selId}/publish`);
  assert.deepEqual(pushes.at(-1).ids, [String(b._id)]);
  assert.ok(bellItems(await bell(asB)).some((x) => x.title === 'Your plan'));
  assert.ok(!bellItems(await bell(asC)).some((x) => x.title === 'Your plan'));
  const selNotif = await AdminNotification.findOne({ title: 'Your plan' }).lean();
  assert.equal((await asC('POST', '/notifications/admin-read', { ids: [`admin-${selNotif._id}`] })).data.recorded, 0);
  const selDetail = (await admin('GET', `/admin/announcements/${selId}`)).data.announcement;
  assert.equal(selDetail.recipientCount, 1);
  assert.equal(selDetail.targets[0].ownerName, b.ownerName);

  // Unpublish: gone from bells, history and read count kept; then it can be edited and published again
  const un = await admin('POST', `/admin/announcements/${id}/unpublish`);
  assert.equal(un.data.announcement.status, 'UNPUBLISHED');
  assert.equal(un.data.announcement.readCount, 2);
  assert.ok(!bellItems(await bell(asA)).some((x) => x.title === 'Maintenance tonight'));
  assert.equal((await admin('POST', `/admin/announcements/${id}/unpublish`)).status, 400);
  const edited = await admin('PATCH', `/admin/announcements/${id}`, { title: 'Maintenance moved' });
  assert.equal(edited.status, 200, edited.text);
  assert.deepEqual(edited.data.announcement.history.map((h) => h.action), ['CREATED', 'PUBLISHED', 'UNPUBLISHED', 'EDITED']);

  // Scheduling: published by the scheduler when due, exactly once even if two checks run together
  const when = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const sch = await admin('POST', '/admin/announcements', { title: 'New feature', message: 'GST reports', scheduledAt: when });
  assert.equal(sch.data.announcement.status, 'SCHEDULED');
  assert.equal(await announcementService.publishDue(new Date()), 0, 'not due yet');
  const later = new Date(Date.now() + 6 * 60 * 1000);
  const [x, y] = await Promise.all([announcementService.publishDue(later), announcementService.publishDue(later)]);
  assert.equal(x + y, 1);
  assert.equal(await AdminNotification.countDocuments({ title: 'New feature' }), 1);
  assert.equal((await Announcement.findById(sch.data.announcement._id).lean()).status, 'PUBLISHED');

  // List, filters, audit
  const list = await admin('GET', '/admin/announcements?status=PUBLISHED');
  assert.ok(list.data.announcements.every((x) => x.status === 'PUBLISHED'));
  assert.equal((await admin('GET', '/admin/announcements?search=moved')).data.announcements.length, 1);
  assert.equal((await admin('GET', '/admin/announcements?status=LIVE')).status, 400);
  const actions = (await AdminAuditLog.find({ targetType: 'ANNOUNCEMENT' }).lean()).map((l) => l.action);
  for (const act of ['ANNOUNCEMENT_CREATED', 'ANNOUNCEMENT_PUBLISHED', 'ANNOUNCEMENT_UNPUBLISHED', 'ANNOUNCEMENT_EDITED', 'ANNOUNCEMENT_SCHEDULED']) {
    assert.ok(actions.includes(act), act);
  }
});

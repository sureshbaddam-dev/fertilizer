import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs, panelClient } = await import('./helpers/adminClient.mjs');
const { AdminLoginEvent } = await import('../src/modules/admin/models/adminLoginEvent.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { User } = await import('../src/modules/auth/user.model.js');
const { maskIdentifier, redactSecrets } = await import('../src/modules/admin/services/adminActivity.service.js');

let server;
before(async () => { await connectTestDb(); server = await startServer(); });
after(async () => { await server.close(); await closeTestDb(); });

const login = (username, password) => panelClient(server)('POST', '/admin/auth/login', { body: { username, password } });

test('helpers: unknown identifiers are masked; secret-looking keys are hidden at any depth', () => {
  assert.equal(maskIdentifier('MySecretPass1!'), 'My*****(14)');
  assert.equal(maskIdentifier('ab'), 'ab*(2)');
  assert.equal(maskIdentifier(''), '');
  assert.deepEqual(
    redactSecrets({ name: 'x', passwordHash: 'h', nested: { refreshToken: 't', list: [{ apiKey: 'k', ok: 1 }] }, signature: 's' }),
    { name: 'x', passwordHash: '[hidden]', nested: { refreshToken: '[hidden]', list: [{ apiKey: '[hidden]', ok: 1 }] }, signature: '[hidden]' }
  );
});

test('sign-ins are recorded with who, outcome, reason and IP, and never the password', async () => {
  const superAdmin = await adminAs(server, 'super_admin', 21);
  const finance = await adminAs(server, 'finance_admin', 22);
  const support = await adminAs(server, 'support_admin', 23);
  const admin = await adminAs(server, 'admin', 24);

  assert.equal((await login(finance.user.email, 'Wrong-Passw0rd!')).status, 401);
  assert.equal((await login('Typed-Password-As-Name1!', 'whatever')).status, 401);
  await User.updateOne({ _id: support.user._id }, { $set: { isActive: false } });
  assert.equal((await login(support.user.email, 'Adm1n!pass')).status, 403);

  const events = await AdminLoginEvent.find().sort({ createdAt: 1 }).lean();
  const text = JSON.stringify(events);
  for (const secret of ['Adm1n!pass', 'Wrong-Passw0rd!', 'whatever', 'Typed-Password-As-Name1!']) {
    assert.ok(!text.includes(secret), `never stores ${secret}`);
  }
  const ok = events.filter((e) => e.outcome === 'SUCCESS');
  assert.equal(ok.length, 4);
  assert.ok(ok.every((e) => e.ipAddress && e.adminId && e.adminRole));
  const wrong = events.find((e) => e.reason === 'INVALID_CREDENTIALS' && String(e.adminId) === String(finance.user._id));
  assert.equal(wrong.identifier, finance.user.email);
  assert.equal(wrong.adminRole, 'finance_admin');
  const unknown = events.find((e) => e.reason === 'INVALID_CREDENTIALS' && !e.adminId);
  assert.equal(unknown.identifier, 'Ty*****(24)');
  assert.equal(events.find((e) => e.reason === 'ACCOUNT_DISABLED').adminName, support.user.ownerName);

  // Only super admins and admins may read activity
  assert.equal((await finance('GET', '/admin/activity/logins')).status, 403);
  const shop = await User.create({ ownerName: 'Shop', mobile: '6000000001', email: 'shop.activity@example.test' });
  assert.equal((await (await server.signIn(shop))('GET', '/admin/activity/logins')).status, 401);

  const all = await admin('GET', '/admin/activity/logins');
  assert.equal(all.status, 200, all.text);
  assert.equal(all.data.pagination.total, 7);
  assert.equal((await admin('GET', '/admin/activity/logins?outcome=FAILED')).data.events.length, 3);
  assert.equal((await admin('GET', `/admin/activity/logins?adminId=${finance.user._id}`)).data.pagination.total, 2);
  assert.equal((await admin('GET', '/admin/activity/logins?limit=2&page=2')).data.events.length, 2);
  assert.equal((await admin('GET', '/admin/activity/logins?outcome=MAYBE')).status, 400);
  assert.equal((await admin('GET', '/admin/activity/logins?from=yesterday')).status, 400);
  assert.equal((await admin('GET', `/admin/activity/logins?search=${encodeURIComponent('(a+)+$')}`)).status, 200);

  const summary = await superAdmin('GET', '/admin/activity/summary');
  assert.equal(summary.data.last24h.successfulSignIns, 4);
  assert.equal(summary.data.last24h.failedSignIns, 3);
  assert.ok(summary.data.admins.some((a) => a.role === 'finance_admin'));
  assert.ok(!JSON.stringify(summary.data).includes('passwordHash'));
});

test('admin actions: filtered, paged and shown without secrets', async () => {
  const superAdmin = await adminAs(server, 'super_admin', 31);
  await AdminAuditLog.create([
    { adminId: superAdmin.user._id, adminName: 'Asha', adminRole: 'SUPER_ADMIN', action: 'SETTING_UPDATED', targetType: 'SETTING', details: 'Changed setting', newValue: { theme: 'dark', smtpPassword: 'p@ss', nested: { accessToken: 'tok' } }, ipAddress: '203.0.113.9, 10.0.0.1' },
    { adminId: superAdmin.user._id, adminName: 'Asha', adminRole: 'super_admin', action: 'COUPON_CREATED', targetType: 'COUPON', targetName: 'DIWALI', details: 'Created coupon DIWALI' },
    { adminId: superAdmin.user._id, adminName: 'Ravi', adminRole: 'admin', action: 'USER_BLOCKED', targetType: 'USER', targetName: 'Shop X', details: 'Blocked' },
  ]);
  const res = await superAdmin('GET', '/admin/activity/audit-logs?search=Asha');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.pagination.total, 2);
  const setting = res.data.logs.find((l) => l.action === 'SETTING_UPDATED');
  assert.deepEqual(setting.newValue, { theme: 'dark', smtpPassword: '[hidden]', nested: { accessToken: '[hidden]' } });
  assert.equal(setting.ipAddress, '203.0.113.9');
  assert.equal(setting.adminRole, 'super_admin');
  assert.ok(!res.text.includes('p@ss') && !res.text.includes('tok"'));

  assert.equal((await superAdmin('GET', '/admin/activity/audit-logs?targetType=COUPON')).data.logs[0].targetName, 'DIWALI');
  assert.equal((await superAdmin('GET', '/admin/activity/audit-logs?action=USER_BLOCKED')).data.pagination.total, 1);
  assert.equal((await superAdmin('GET', '/admin/activity/audit-logs?action=bad%20value!')).status, 400);
  assert.equal((await superAdmin('GET', '/admin/activity/audit-logs?action[$ne]=x')).data.pagination.total >= 3, true, 'operator keys are not passed to the query');
  const summary = await superAdmin('GET', '/admin/activity/summary');
  assert.ok(summary.data.actions.includes('COUPON_CREATED'));
  assert.ok(summary.data.targetTypes.includes('SETTING'));
});

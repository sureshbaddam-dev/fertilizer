import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

// A small limit so the last test can reach it; earlier tests stay well below it
process.env.RATE_LIMIT_MAX_ADMIN_DATA_OPS = '25';
const { startServer } = await import('./helpers/http.mjs');

const { default: bcrypt } = await import('bcryptjs');
const { backupService, loadBackupSnapshotData, verifyBackupData } = await import('../src/modules/admin/services/backup.service.js');
const { restoreService } = await import('../src/modules/admin/services/restore.service.js');
const { planRetention, backupRetentionService, istDateKey } = await import('../src/modules/admin/services/backupRetention.service.js');
const { acquireJobLock, recoverInterruptedJobs, BACKUP_LOCK, RESTORE_LOCK } = await import('../src/modules/admin/services/backupJobLock.service.js');
const { runScheduledBackupCheck, nextScheduledRun } = await import('../src/jobs/backupScheduler.job.js');
const { getBackupDbConnection } = await import('../src/config/backupDb.config.js');
const { getBackupModels } = await import('../src/modules/admin/models/backupAtlas.model.js');
const { AdminAlert } = await import('../src/modules/admin/models/adminAlert.model.js');
const { SystemSetting } = await import('../src/modules/admin/models/systemSetting.model.js');
const { User } = await import('../src/modules/auth/user.model.js');

const crypto = await import('node:crypto');
const ORIGIN = 'https://shop.example.test';
const model = (name) => mongoose.model(name);
const models = async () => getBackupModels(await getBackupDbConnection());
const backup = async () => (await backupService.createDatabaseBackup({ adminUser: null })).backupId;
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const wipeAll = async () => {
  for (const c of await mongoose.connection.db.collections()) await c.deleteMany({});
  const conn = await getBackupDbConnection();
  for (const c of await conn.db.collections()) await c.deleteMany({});
};
const setQuota = (quotaMB) => SystemSetting.updateOne({ key: 'backupStorage' }, { $set: { value: { quotaMB } } }, { upsert: true });
const setSchedule = (enabled) => SystemSetting.updateOne({ key: 'backupSchedule' }, { $set: { value: { enabled, timeIST: '02:30' } } }, { upsert: true });

let server;
before(async () => {
  await connectTestDb();
  server = await startServer();
});
after(async () => { await server.close(); await closeTestDb(); });

test('a backup is streamed into checksummed chunks, checked right away, and passes a later verify', async () => {
  await wipeAll();
  const s = await createShop('A');
  const p = await s.product('Urea');
  await s.buy(p, 50);
  await s.sell(p, 2);
  const meta = await backupService.createDatabaseBackup({ adminUser: null });

  assert.equal(meta.status, 'COMPLETED');
  assert.equal(meta.formatVersion, 2);
  assert.equal(meta.backupType, 'MANUAL');
  assert.equal(meta.verification.status, 'PASSED');
  assert.match(meta.backupId, /^BACKUP-\d{14}-[0-9A-F]{6}$/);
  assert.match(meta.checksum, /^[0-9a-f]{64}$/);

  const { ChunkModel, SnapshotModel } = await models();
  const chunks = await ChunkModel.find({ backupId: meta.backupId }).sort({ chunkIndex: 1 }).lean();
  assert.equal(chunks.length, meta.chunkCount);
  for (const [i, c] of chunks.entries()) {
    assert.equal(c.chunkIndex, i);
    assert.equal(c.totalChunks, chunks.length);
    assert.equal(sha256(c.payloadJson), c.sha256, 'each chunk carries the SHA-256 of its text');
    assert.ok(c.sizeBytes <= 4 * 1024 * 1024 + 1024);
  }
  // Collection checksums are the hash of their chunk hashes, in order
  for (const stat of meta.collectionStats) {
    const own = chunks.filter((c) => c.collectionName === stat.collectionName);
    assert.equal(stat.sha256, sha256(own.map((c) => c.sha256).join('')));
    assert.equal(stat.recordCount, own.reduce((n, c) => n + c.recordCount, 0));
  }
  assert.equal((await SnapshotModel.findOne({ backupId: meta.backupId }).lean()).snapshotData.formatVersion, 2);

  // The data is the live data, with the original IDs
  const data = await loadBackupSnapshotData(await getBackupDbConnection(), meta.backupId);
  assert.equal(String(data.users[0]._id), String(s.userId));
  assert.equal(data.salesInvoices.length, 1);
  for (const name of ['adminAuditLogs', 'adminNotifications', 'supportNotifications']) {
    assert.ok(meta.collectionStats.some((c) => c.collectionName === name), `${name} is backed up`);
  }

  // The copy kept in the backup database, by original _id
  const conn = await getBackupDbConnection();
  assert.ok(await conn.collection('salesInvoices').findOne({ _id: data.salesInvoices[0]._id }));

  const result = await backupService.verifyBackup(meta.backupId, null);
  assert.equal(result.verification.status, 'PASSED');
});

test('tampered, missing or altered chunks fail verification, raise an alert, and block restore', async () => {
  await wipeAll();
  const s = await createShop('B');
  await s.product('DAP');
  const { ChunkModel, MetadataModel } = await models();

  // 1. One changed character
  const id = await backup();
  const chunk = await ChunkModel.findOne({ backupId: id, collectionName: 'products' });
  await ChunkModel.updateOne({ _id: chunk._id }, { payloadJson: chunk.payloadJson.replace('DAP', 'DAQ') });
  const res = await backupService.verifyBackup(id, null);
  assert.equal(res.verification.status, 'FAILED');
  assert.match(res.verification.message, /does not match its checksum/);
  assert.equal((await MetadataModel.findOne({ backupId: id }).lean()).verification.status, 'FAILED');
  const alert = await AdminAlert.findOne({ type: 'BACKUP_VERIFY_FAILED', relatedId: id }).lean();
  assert.ok(alert, 'alert stored');
  assert.equal(alert.severity, 'CRITICAL');
  await assert.rejects(restoreService.executeRestore({ backupId: id, confirmationText: 'RESTORE' }), /failed|corrupted/i);

  // 2. A chunk removed (verification status still PASSED: the restore re-checks by itself)
  const id2 = await backup();
  await ChunkModel.deleteOne({ backupId: id2, chunkIndex: 0 });
  await assert.rejects(restoreService.executeRestore({ backupId: id2, confirmationText: 'RESTORE' }), /missing or corrupted.*Nothing was restored/);

  // 3. A chunk rewritten with a matching hash but the wrong collection checksum
  const id3 = await backup();
  const c3 = await ChunkModel.findOne({ backupId: id3, collectionName: 'products' });
  const forged = c3.payloadJson.replace('DAP', 'DAQ');
  await ChunkModel.updateOne({ _id: c3._id }, { payloadJson: forged, sha256: sha256(forged) });
  const meta3 = await MetadataModel.findOne({ backupId: id3 }).lean();
  await assert.rejects(verifyBackupData(await getBackupDbConnection(), meta3), /checksum mismatch in products/);
});

test('only one backup at a time: a live lock refuses, a stale lock is taken over, interrupted jobs are recovered', async () => {
  await wipeAll();
  await createShop('C');
  const { LockModel, MetadataModel, ChunkModel } = await models();

  const held = await acquireJobLock(BACKUP_LOCK, 'OTHER-SERVER-JOB');
  assert.ok(held);
  assert.equal(await acquireJobLock(BACKUP_LOCK, 'SECOND'), null, 'second holder refused');
  await assert.rejects(backup(), /Another backup is running/);
  await held.release();
  assert.ok(await backup(), 'runs once released');

  // A lock whose holder stopped renewing it (crashed server) is taken over
  await LockModel.create({ _id: BACKUP_LOCK, ownerId: 'dead', jobId: 'DEAD', acquiredAt: new Date(0), heartbeatAt: new Date(0), expiresAt: new Date(Date.now() - 1000) });
  assert.ok(await backup(), 'stale lock taken over');

  // Interrupted backup: silent for 5 minutes -> FAILED and its partial data removed. A fresh one is left alone.
  const old = new Date(Date.now() - 5 * 60 * 1000);
  await MetadataModel.create({ backupId: 'BACKUP-20260101000000-DEAD01', status: 'IN_PROGRESS', formatVersion: 2, heartbeatAt: old });
  await ChunkModel.create({ backupId: 'BACKUP-20260101000000-DEAD01', chunkIndex: 0, totalChunks: 0, payloadJson: '{}' });
  await MetadataModel.create({ backupId: 'BACKUP-20260101000000-LIVE01', status: 'IN_PROGRESS', formatVersion: 2, heartbeatAt: new Date() });
  const recovered = await recoverInterruptedJobs();
  assert.deepEqual(recovered.backups, ['BACKUP-20260101000000-DEAD01']);
  const dead = await MetadataModel.findOne({ backupId: 'BACKUP-20260101000000-DEAD01' }).lean();
  assert.equal(dead.status, 'FAILED');
  assert.match(dead.errorMessage, /Interrupted/);
  assert.equal(await ChunkModel.countDocuments({ backupId: 'BACKUP-20260101000000-DEAD01' }), 0);
  assert.equal((await MetadataModel.findOne({ backupId: 'BACKUP-20260101000000-LIVE01' }).lean()).status, 'IN_PROGRESS');
  await MetadataModel.deleteOne({ backupId: 'BACKUP-20260101000000-LIVE01' });

  // While a restore runs: no backup, no second restore
  const restoring = await acquireJobLock(RESTORE_LOCK, 'RESTORE-X');
  await assert.rejects(backup(), /restore is running/);
  const id = (await MetadataModel.findOne({ status: 'COMPLETED' }).lean()).backupId;
  await assert.rejects(restoreService.executeRestore({ backupId: id, confirmationText: 'RESTORE' }), /already in progress/);
  await restoring.release();
});

test('a shop backup holds only that shop, cannot be restored into another shop, and restores the shop alone', async () => {
  await wipeAll();
  const [a, b] = [await createShop('ShopA'), await createShop('ShopB')];
  for (const s of [a, b]) {
    const p = await s.product('Potash');
    await s.buy(p, 10);
    await s.sell(p, 1);
  }
  await User.updateOne({ _id: a.userId }, { passwordHash: 'shop-a-hash' });
  const meta = await backupService.createShopBackup({ shopId: String(a.userId), adminUser: null });
  assert.equal(meta.backupType, 'SHOP');
  assert.equal(meta.scope, 'SHOP');
  assert.equal(meta.targetUserId, String(a.userId));
  assert.match(meta.backupId, /^SHOP-/);

  const data = await loadBackupSnapshotData(await getBackupDbConnection(), meta.backupId);
  assert.deepEqual(data.users.map((u) => String(u._id)), [String(a.userId)]);
  assert.equal(data.users[0].passwordHash, 'shop-a-hash', 'internal backup keeps the hash');
  for (const [name, records] of Object.entries(data)) {
    if (name === 'users') continue;
    assert.ok(records.every((r) => String(r.userId) === String(a.userId)), `${name} holds another shop's data`);
  }
  assert.equal(data.subscriptionPlans, undefined, 'no platform data in a shop backup');

  await assert.rejects(
    restoreService.executeRestore({ backupId: meta.backupId, targetUserId: String(b.userId), confirmationText: 'RESTORE' }),
    /holds another shop/
  );
  await assert.rejects(backupService.createShopBackup({ shopId: 'nope', adminUser: null }), /valid shop/);
  const admin = await User.create({ ownerName: 'Adm', mobile: '9000000777', role: 'admin' });
  await assert.rejects(backupService.createShopBackup({ shopId: String(admin._id), adminUser: null }), /not shops/);

  // Shop A loses its bills; restoring its shop backup brings them back and leaves shop B as it was
  const bBefore = await model('SalesInvoice').find({ userId: b.userId }).lean();
  await model('SalesInvoice').deleteMany({ userId: a.userId });
  const result = await restoreService.executeRestore({ backupId: meta.backupId, targetUserId: String(a.userId), confirmationText: 'RESTORE' });
  assert.equal(result.status, 'COMPLETED', result.errorMessage);
  assert.equal(await model('SalesInvoice').countDocuments({ userId: a.userId }), 1);
  assert.deepEqual(await model('SalesInvoice').find({ userId: b.userId }).lean(), bBefore);
});

test('retention plan: 7 daily, 4 weekly, 10 manual, 14-day safety; shop backups, running jobs and the last verified backup are kept', () => {
  const now = new Date('2026-12-21T06:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const list = [];
  // 40 days of scheduled backups at 02:30 IST (21:00 UTC the day before)
  for (let i = 0; i < 40; i += 1) {
    const createdAt = new Date(Date.UTC(2026, 11, 20, 21, 0) - i * day);
    list.push({ backupId: `AUTO-${i}`, backupType: 'SCHEDULED', status: 'COMPLETED', createdAt, scheduledDateKey: istDateKey(createdAt) });
  }
  for (let i = 0; i < 13; i += 1) list.push({ backupId: `BACKUP-${i}`, status: 'COMPLETED', createdAt: new Date(now - i * 3600e3) }); // no backupType: older records
  list.push({ backupId: 'SAFETY-new', status: 'COMPLETED', createdAt: new Date(now - 13 * day) });
  list.push({ backupId: 'SAFETY-old', status: 'COMPLETED', createdAt: new Date(now - 15 * day) });
  list.push({ backupId: 'SHOP-old', backupType: 'SHOP', status: 'COMPLETED', createdAt: new Date(now - 300 * day) });
  list.push({ backupId: 'BACKUP-failed', status: 'FAILED', createdAt: new Date(now - 300 * day) });
  list.push({ backupId: 'AUTO-skipped', backupType: 'SCHEDULED', status: 'SKIPPED', createdAt: new Date(now - 300 * day) });

  const protectedIds = new Map([['BACKUP-12', 'the newest verified full backup']]);
  const plan = planRetention(list, { now, protectedIds });
  const kept = new Set(plan.keep.map((b) => b.backupId));
  const removed = new Set(plan.delete.map((b) => b.backupId));
  assert.equal(kept.size + removed.size, list.length);

  for (let i = 0; i < 7; i += 1) assert.ok(kept.has(`AUTO-${i}`), `daily ${i}`);
  const weekly = [...kept].filter((id) => /^AUTO-\d+$/.test(id) && Number(id.slice(5)) >= 7);
  assert.equal(weekly.length, 4, `weekly kept: ${weekly}`);
  const weeks = new Set(weekly.map((id) => list.find((b) => b.backupId === id).createdAt.toISOString().slice(0, 10)));
  assert.equal(weeks.size, 4);
  assert.equal([...removed].filter((id) => id.startsWith('AUTO-')).length, 40 - 11);

  for (let i = 0; i < 10; i += 1) assert.ok(kept.has(`BACKUP-${i}`));
  assert.ok(removed.has('BACKUP-10') && removed.has('BACKUP-11'));
  assert.ok(kept.has('BACKUP-12'), 'the last verified backup is never deleted');
  assert.ok(kept.has('SAFETY-new') && removed.has('SAFETY-old'));
  assert.ok(kept.has('SHOP-old') && kept.has('BACKUP-failed') && kept.has('AUTO-skipped'));
});

test('applying retention deletes only what the policy drops, with its data, and never the newest verified backup', async () => {
  await wipeAll();
  await createShop('R');
  const verifiedId = await backup(); // the only verified full backup
  const { MetadataModel, ChunkModel, SnapshotModel } = await models();
  // 11 newer manual backups that "failed" their verification: the policy keeps the 10 newest of all 12
  for (let i = 0; i < 11; i += 1) {
    const id = await backup();
    await MetadataModel.updateOne({ backupId: id }, { 'verification.status': 'FAILED' });
  }
  await MetadataModel.updateOne({ backupId: verifiedId }, { createdAt: new Date(Date.now() - 60 * 1000) });
  // Leftover chunks of a backup whose record is gone
  await ChunkModel.create({ backupId: 'BACKUP-ORPHAN', chunkIndex: 0, totalChunks: 1, payloadJson: '{}' });

  const preview = await backupRetentionService.preview();
  assert.equal(preview.delete.length, 1);
  assert.ok(preview.keep.some((b) => b.backupId === verifiedId && /verified/.test(b.reason)), 'newest verified kept though oldest');

  const result = await backupRetentionService.apply({ adminUser: null });
  assert.equal(result.deleted.length, 1);
  const gone = result.deleted[0].backupId;
  assert.equal(await MetadataModel.countDocuments({ backupId: gone }), 0);
  assert.equal(await ChunkModel.countDocuments({ backupId: gone }), 0);
  assert.equal(await SnapshotModel.countDocuments({ backupId: gone }), 0);
  assert.equal(await ChunkModel.countDocuments({ backupId: 'BACKUP-ORPHAN' }), 0);
  assert.ok(await MetadataModel.exists({ backupId: verifiedId }));
  await assert.rejects(backupService.deleteBackup(verifiedId, 'DELETE', null), /newest verified full backup/);
});

test('storage limits refuse a backup that would not fit; the daily job skips with an alert and runs once per day', async () => {
  await wipeAll();
  await createShop('S');
  const { MetadataModel } = await models();

  await setQuota(0.001);
  await assert.rejects(backup(), (err) => err.statusCode === 409 && /Not enough storage/.test(err.message));

  const after0230 = new Date('2026-12-20T21:30:00Z'); // 03:00 on 21 Dec in India
  await setSchedule(false);
  assert.equal((await runScheduledBackupCheck({ now: after0230 })).action, 'disabled');
  await setSchedule(true);
  assert.equal((await runScheduledBackupCheck({ now: new Date('2026-12-20T20:30:00Z') })).action, 'not-due', '02:00 India time');

  const skipped = await runScheduledBackupCheck({ now: after0230 });
  assert.equal(skipped.action, 'skipped');
  assert.equal(skipped.scheduledDateKey, '2026-12-21');
  assert.equal((await MetadataModel.findOne({ scheduledDateKey: '2026-12-21' }).lean()).status, 'SKIPPED');
  assert.ok(await AdminAlert.exists({ type: 'BACKUP_SKIPPED' }));
  assert.equal((await runScheduledBackupCheck({ now: after0230 })).action, 'already-done', 'a day is attempted once');

  await setQuota(512);
  const nextDay = new Date('2026-12-21T21:30:00Z');
  const ran = await runScheduledBackupCheck({ now: nextDay });
  assert.equal(ran.action, 'backed-up');
  const meta = await MetadataModel.findOne({ backupId: ran.backupId }).lean();
  assert.equal(meta.backupType, 'SCHEDULED');
  assert.equal(meta.scheduledDateKey, '2026-12-22');
  assert.equal(meta.verification.status, 'PASSED');
  assert.equal((await runScheduledBackupCheck({ now: nextDay })).action, 'already-done');
  // Even a direct second attempt for the same day is refused by the unique day index
  await assert.rejects(backupService.createScheduledBackup({ scheduledDateKey: '2026-12-22' }), /already exists/);
  await setSchedule(false);

  assert.equal(nextScheduledRun(new Date('2026-12-20T20:30:00Z'), '02:30').toISOString(), '2026-12-20T21:00:00.000Z');
  assert.equal(nextScheduledRun(after0230, '02:30').toISOString(), '2026-12-21T21:00:00.000Z');
});

// ---- Over HTTP: roles, streamed download, settings, alerts, rate limit ----

const panel = () => {
  const jar = new Map();
  let csrf = null;
  const call = async (method, path, { body, token } = {}) => {
    if (!csrf && method !== 'GET') await call('GET', '/auth/csrf-token');
    const headers = { origin: ORIGIN };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (token) headers.authorization = `Bearer ${token}`;
    if (csrf && method !== 'GET') headers['x-xsrf-token'] = csrf;
    const res = await server.request(method, path, { body, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, ...rest] = pair.split('=');
      jar.set(name, rest.join('='));
    }
    if (res.data?.csrfToken) csrf = res.data.csrfToken;
    return res;
  };
  return call;
};
const adminAs = async (role, n) => {
  const email = `${role.replace('_', '')}${n}@example.test`;
  await User.create({ ownerName: role, mobile: `90000009${String(n).padStart(2, '0')}`, email, role, passwordHash: await bcrypt.hash('Adm1n!pass', 4) });
  const call = panel();
  const res = await call('POST', '/admin/auth/login', { body: { username: email, password: 'Adm1n!pass' } });
  assert.equal(res.status, 200, res.text);
  const token = res.data.accessToken;
  return (method, path, body) => call(method, path, { body, token });
};

test('roles are enforced by the server; downloads stream without password hashes', async () => {
  await wipeAll();
  const s = await createShop('H');
  await User.updateOne({ _id: s.userId }, { passwordHash: '$2b$10$shophashshophashshophashshophashshophashshophashshoph' });
  const [superAdmin, admin, finance, support] = [
    await adminAs('super_admin', 1), await adminAs('admin', 2), await adminAs('finance_admin', 3), await adminAs('support_admin', 4),
  ];

  const created = await admin('POST', '/admin/backups');
  assert.equal(created.status, 200, created.text);
  const id = created.data.backupId;
  assert.equal((await admin('POST', `/admin/backups/${id}/verify`)).data.verification.status, 'PASSED');
  assert.equal((await admin('POST', '/admin/backups/shop', { userId: String(s.userId) })).status, 200);

  for (const call of [finance, support]) {
    assert.equal((await call('POST', '/admin/backups')).status, 403);
    assert.equal((await call('GET', '/admin/backups')).status, 403);
    assert.equal((await call('GET', '/admin/alerts')).status, 403);
  }
  // admin: no download, delete, restore, retention apply or settings change
  assert.equal((await admin('GET', `/admin/backups/${id}/download`)).status, 403);
  assert.equal((await admin('DELETE', `/admin/backups/${id}`, { confirmationText: 'DELETE' })).status, 403);
  assert.equal((await admin('POST', '/admin/backups/retention/apply', { confirmationText: 'APPLY RETENTION' })).status, 403);
  assert.equal((await admin('PATCH', '/admin/backups/settings/schedule', { enabled: true })).status, 403);
  assert.equal((await admin('GET', '/admin/backups/settings')).status, 200);
  assert.equal((await admin('GET', '/admin/backups/retention/preview')).status, 200);

  const download = await superAdmin('GET', `/admin/backups/${id}/download`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), new RegExp(`attachment; filename="${id}_FULL_SNAPSHOT.json"`));
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(download.json.snapshotData.users.some((u) => String(u._id) === String(s.userId)), true);
  assert.doesNotMatch(download.text, /\$2[aby]\$|passwordHash|adminRefreshJtiHash|currentRefreshToken/);
  assert.equal((await superAdmin('GET', '/admin/backups/BAD$ID/download')).status, 404);

  // Paged, filtered history
  const page = await admin('GET', '/admin/backups?page=1&limit=1&type=SHOP');
  assert.equal(page.data.total, 1);
  assert.equal(page.data.items[0].backupType, 'SHOP');
  assert.ok(Array.isArray((await admin('GET', '/admin/backups')).data), 'unpaged list kept for the current panel');

  // Settings: storage figures, schedule off by default, audited change by super_admin only
  const settings = (await superAdmin('GET', '/admin/backups/settings')).data;
  assert.equal(settings.schedule.enabled, false);
  assert.equal(settings.schedule.timeIST, '02:30');
  assert.equal(settings.storage.quotaBytes, 512 * 1024 * 1024);
  assert.deepEqual(settings.retentionPolicy, { scheduledDaily: 7, scheduledWeekly: 4, manualLatest: 10, safetyDays: 14 });
  assert.equal((await superAdmin('PATCH', '/admin/backups/settings/storage', { quotaMB: 5 })).status, 400);
  assert.equal((await superAdmin('PATCH', '/admin/backups/settings/schedule', { enabled: 'yes' })).status, 400);
  const on = await superAdmin('PATCH', '/admin/backups/settings/schedule', { enabled: true });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.data.schedule.enabled, true);
  assert.ok(on.data.schedule.nextRunAt);
  assert.equal((await superAdmin('PATCH', '/admin/backups/settings/schedule', { enabled: false })).data.schedule.enabled, false);
  assert.ok(await model('AdminAuditLog').exists({ action: 'BACKUP_SCHEDULE_UPDATED' }));
  assert.equal((await superAdmin('POST', '/admin/backups/retention/apply', { confirmationText: 'yes' })).status, 400);

  // Alerts
  await AdminAlert.create({ type: 'BACKUP_FAILED', severity: 'CRITICAL', title: 'Test', message: 'Test alert' });
  const alerts = await admin('GET', '/admin/alerts');
  assert.equal(alerts.data.unreadCount, 1);
  assert.equal((await admin('PATCH', `/admin/alerts/${alerts.data.items[0]._id}/read`)).data.updated, 1);
  assert.equal((await admin('PATCH', '/admin/alerts/not-an-id/read')).status, 404);
  assert.equal((await admin('GET', '/admin/alerts')).data.unreadCount, 0);
});

test('backup, restore and download requests are rate limited; reading lists is not', async () => {
  const call = await adminAs('admin', 5);
  for (let i = 0; i < 30; i += 1) assert.equal((await call('GET', '/admin/backups/overview')).status, 200);
  let limited = 0;
  for (let i = 0; i < 26 && !limited; i += 1) {
    if ((await call('POST', '/admin/backups/BACKUP-1-X/verify')).status === 429) limited = i + 1;
  }
  assert.ok(limited > 0 && limited <= 26, 'the 26th sensitive request within the window is refused at the latest');
});

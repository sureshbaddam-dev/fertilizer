import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { backupService } = await import('../src/modules/admin/services/backup.service.js');
const { SystemErrorLog } = await import('../src/modules/admin/models/systemErrorLog.model.js');
const { AdminAlert } = await import('../src/modules/admin/models/adminAlert.model.js');
const { systemHealthService } = await import('../src/modules/admin/services/systemHealth.service.js');

let server;
before(async () => {
  await connectTestDb();
  // Backups live in a separate test database that connectTestDb does not drop
  const { getBackupDbConnection } = await import('../src/config/backupDb.config.js');
  for (const c of await (await getBackupDbConnection()).db.collections()) await c.deleteMany({});
  server = await startServer();
});
after(async () => { await server.close(); await closeTestDb(); });

test('system health reports real checks, flags problems, and never shows credentials', async () => {
  const admin = await adminAs(server, 'admin', 41);
  const finance = await adminAs(server, 'finance_admin', 42);
  assert.equal((await finance('GET', '/admin/system/health')).status, 403);

  // Nothing backed up yet: degraded, with the reasons listed
  let res = await admin('GET', '/admin/system/health');
  assert.equal(res.status, 200, res.text);
  let h = res.data;
  assert.equal(h.database.ok, true);
  assert.equal(h.database.state, 'connected');
  assert.equal(h.database.topology, 'replica set');
  assert.ok(h.database.collections > 0 && h.database.pingMs >= 0);
  assert.equal(h.backupDatabase.ok, true);
  assert.equal(h.status, 'DEGRADED');
  assert.ok(h.issues.some((i) => /No completed full backup/.test(i.text)));
  assert.ok(h.issues.some((i) => /Redis/.test(i.text)), 'tests run without Redis, and the page says so');
  assert.equal(h.scheduler.enabled, false);
  assert.equal(typeof h.storage.usedPercent, 'number');
  assert.ok(h.api.uptimeSeconds >= 0 && h.api.nodeVersion.startsWith('v'));

  // A verified backup clears the backup warnings
  const meta = await backupService.createDatabaseBackup({ adminUser: null });
  h = (await admin('GET', '/admin/system/health')).data;
  assert.equal(h.backups.lastSuccessfulBackup.backupId, meta.backupId);
  assert.equal(h.backups.lastVerifiedBackup.backupId, meta.backupId);
  assert.ok(!h.issues.some((i) => /backup/i.test(i.text) && /No completed|verification/.test(i.text)));

  // A server error is stored redacted and shows up
  const { globalErrorHandler } = await import('../src/middlewares/error.middleware.js');
  await new Promise((resolve) => {
    const req = { method: 'GET', originalUrl: '/api/v1/products/6650a1b2c3d4e5f6a7b8c9d0?x=1', headers: {} };
    const res2 = { status() { return this; }, json() { resolve(); return this; } };
    globalErrorHandler(new Error('connect failed mongodb://user:pw@db.example.test:27017/x for owner@example.test 9876543210'), req, res2, () => {});
  });
  await new Promise((r) => setTimeout(r, 200));
  const stored = await SystemErrorLog.findOne().lean();
  assert.equal(stored.statusCode, 500);
  assert.equal(stored.path, '/api/v1/products/:id');
  for (const secret of ['user:pw', 'db.example.test', 'owner@example.test', '9876543210']) {
    assert.ok(!stored.message.includes(secret), `stored message hides ${secret}`);
  }

  await AdminAlert.create({ type: 'BACKUP_FAILED', severity: 'CRITICAL', title: 'Backup failed', message: 'Daily backup failed' });
  res = await admin('GET', '/admin/system/health');
  h = res.data;
  assert.equal(h.errors.last24h, 1);
  assert.equal(h.errors.recent[0].path, '/api/v1/products/:id');
  assert.equal(h.alerts.unread, 1);
  assert.ok(h.issues.some((i) => /server error/.test(i.text)));
  for (const secret of ['mongodb://', '127.0.0.1:27999', 'vedixa_test_', process.env.ADMIN_JWT_SECRET, process.env.RAZORPAY_KEY_SECRET]) {
    assert.ok(!res.text.includes(secret), `response never contains ${String(secret).slice(0, 12)}`);
  }

  // A failing check is reported as failed with a fixed message, never the raw error
  const original = backupService.getBackupOverview;
  backupService.getBackupOverview = async () => { throw new Error('mongodb://secret@host failure'); };
  try {
    const report = await systemHealthService.report();
    assert.equal(report.backups.ok, false);
    assert.equal(report.backups.error, 'Backup check failed.');
    assert.ok(!JSON.stringify(report).includes('secret@host'));
  } finally {
    backupService.getBackupOverview = original;
  }
});

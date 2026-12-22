// Control Center foundation: who sees which sidebar section, the table helpers, how backups are described,
// and the Backup & Recovery API calls (paths, methods, bodies).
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

const { navigationFor, findNavItem, NAV_GROUPS, ALL_ADMIN_ROLES, FINANCE_ROLES, CORE_ADMIN_ROLES } = await import('../src/layouts/adminNavigation.js');
const { sortRows, nextSort, filterRows, pageWindow } = await import('../src/components/ui/tableUtils.js');
const view = await import('../src/pages/Backups/backupView.js');

const labelsFor = (role) => navigationFor(role).flatMap((g) => g.items.map((i) => i.label));

test('sidebar: the five groups in order, each role sees only its sections', () => {
  assert.deepEqual(NAV_GROUPS.map((g) => g.title), ['Overview', 'Business Management', 'Data Management', 'Customer Operations', 'Security & System']);

  const superAdmin = labelsFor('super_admin');
  for (const label of ['Dashboard', 'Analytics', 'Shops', 'Subscriptions', 'Payments', 'Coupons', 'Demo Requests', 'Backup & Recovery', 'Shop Data Transfer', 'Support Center', 'Notifications', 'Announcements', 'Admin Activity', 'Audit Logs', 'System Health', 'Settings']) {
    assert.ok(superAdmin.includes(label), `super_admin sees ${label}`);
  }
  assert.equal(labelsFor('admin').includes('Shop Data Transfer'), false, 'data transfer: super admin only');
  assert.ok(labelsFor('admin').includes('Backup & Recovery'));

  const finance = labelsFor('finance_admin');
  assert.ok(finance.includes('Payments') && finance.includes('Subscriptions'));
  for (const hidden of ['Backup & Recovery', 'Audit Logs', 'Settings', 'Notifications', 'Admins & Roles']) assert.equal(finance.includes(hidden), false, hidden);

  const support = labelsFor('SUPPORT_ADMIN ');
  assert.ok(support.includes('Support Center') && support.includes('Shops'));
  for (const hidden of ['Payments', 'Subscriptions', 'Backup & Recovery', 'Audit Logs']) assert.equal(support.includes(hidden), false, hidden);

  assert.deepEqual(navigationFor('owner'), [], 'shop accounts see nothing');
  assert.deepEqual(navigationFor(undefined), []);
});

test('sidebar: every section is a built page with a route for the same roles; the breadcrumb finds it', async () => {
  const items = NAV_GROUPS.flatMap((g) => g.items);
  assert.deepEqual(items.filter((i) => i.planned || i.soon), [], 'no "Soon" placeholders are left');

  // Each sidebar link has a route in the router, guarded by the same roles
  const { readFile } = await import('node:fs/promises');
  const router = await readFile(new URL('../src/routes/adminRouter.jsx', import.meta.url), 'utf8');
  const roleLists = { ALL_ADMIN_ROLES: ALL_ADMIN_ROLES, FINANCE_ROLES: FINANCE_ROLES, CORE_ADMIN_ROLES: CORE_ADMIN_ROLES };
  for (const item of items) {
    const sub = item.path.replace(/^\/admin\//, '');
    const m = router.match(new RegExp(`path: '${sub}', element: wrapAdminRoute\\(\\w+, true, ([^)]+)\\)`));
    assert.ok(m, `route for ${item.label}`);
    const routeRoles = roleLists[m[1].trim()] || JSON.parse(m[1].trim().replace(/'/g, '"'));
    assert.deepEqual([...routeRoles].sort(), [...item.roles].sort(), `${item.label}: sidebar and route roles match`);
  }
  for (const [path, label] of [['/admin/coupons', 'Coupons'], ['/admin/demo-requests', 'Demo Requests'], ['/admin/data-transfer', 'Shop Data Transfer'], ['/admin/announcements', 'Announcements'], ['/admin/admin-activity', 'Admin Activity'], ['/admin/system-health', 'System Health']]) {
    assert.equal(findNavItem(path).item.label, label);
  }

  assert.equal(findNavItem('/admin/users/abc123').item.label, 'Shops');
  assert.equal(findNavItem('/admin/backups').group.title, 'Data Management');
  assert.equal(findNavItem('/admin/subscriptions/history').item.label, 'Subscriptions');
  assert.equal(findNavItem('/admin/usersX'), null, 'a prefix alone is not a match');
});

test('tables: sorting by text, number and date; empty values last; three-click cycle', () => {
  const columns = [{ key: 'name' }, { key: 'size' }, { key: 'createdAt' }, { key: 'total', sortValue: (r) => r.items?.length }];
  const rows = [
    { name: 'b', size: 10, createdAt: '2026-01-02T00:00:00.000Z', items: [1] },
    { name: 'A', size: 2, createdAt: '2026-01-10T00:00:00.000Z', items: [1, 2, 3] },
    { name: 'c', size: null, createdAt: '2025-12-31T00:00:00.000Z' },
  ];
  assert.deepEqual(sortRows(rows, { key: 'name', direction: 'asc' }, columns).map((r) => r.name), ['A', 'b', 'c']);
  assert.deepEqual(sortRows(rows, { key: 'size', direction: 'asc' }, columns).map((r) => r.size), [2, 10, null]);
  assert.deepEqual(sortRows(rows, { key: 'size', direction: 'desc' }, columns).map((r) => r.size), [10, 2, null]);
  assert.deepEqual(sortRows(rows, { key: 'createdAt', direction: 'desc' }, columns).map((r) => r.name), ['A', 'b', 'c']);
  assert.deepEqual(sortRows(rows, { key: 'total', direction: 'desc' }, columns).map((r) => r.name), ['A', 'b', 'c']);
  assert.equal(sortRows(rows, null, columns), rows);
  assert.deepEqual(rows.map((r) => r.name), ['b', 'A', 'c'], 'input unchanged');

  assert.deepEqual(nextSort(null, 'size'), { key: 'size', direction: 'asc' });
  assert.deepEqual(nextSort({ key: 'size', direction: 'asc' }, 'size'), { key: 'size', direction: 'desc' });
  assert.equal(nextSort({ key: 'size', direction: 'desc' }, 'size'), null);
  assert.deepEqual(nextSort({ key: 'size', direction: 'desc' }, 'name'), { key: 'name', direction: 'asc' });

  assert.deepEqual(filterRows(rows, ' a ', columns).map((r) => r.name), ['A']);
  assert.deepEqual(pageWindow({ page: 3, pageSize: 20, total: 45 }), { page: 3, pages: 3, from: 41, to: 45, total: 45 });
  assert.deepEqual(pageWindow({ page: 9, pageSize: 20, total: 45 }).page, 3, 'page clamped');
  assert.deepEqual(pageWindow({ page: 1, pageSize: 10, total: 0 }), { page: 1, pages: 1, from: 0, to: 0, total: 0 });
});

test('backups: type, status, integrity and storage are described from real fields only', () => {
  assert.equal(view.backupTypeOf({ backupId: 'SAFETY-1' }), 'SAFETY');
  assert.equal(view.backupTypeOf({ backupId: 'BACKUP-1' }), 'MANUAL');
  assert.equal(view.backupTypeOf({ backupId: 'X', backupType: 'SHOP' }), 'SHOP');

  assert.equal(view.verificationView({ status: 'COMPLETED', formatVersion: 2, verification: { status: 'PASSED' } }).label, 'Verified');
  assert.equal(view.verificationView({ status: 'COMPLETED', formatVersion: 1, verification: { status: 'PASSED' } }).label, 'Counts checked');
  assert.equal(view.verificationView({ status: 'COMPLETED', verification: { status: 'FAILED', message: 'chunk 3' } }).tone, 'danger');
  assert.equal(view.verificationView({ status: 'COMPLETED' }).label, 'Not checked');
  assert.equal(view.verificationView({ status: 'FAILED' }).label, '—');
  assert.equal(view.statusView('SKIPPED').label, 'Skipped');

  assert.equal(view.storageLevel({ canRunManual: true, canRunScheduled: true }).tone, 'success');
  assert.equal(view.storageLevel({ canRunManual: true, canRunScheduled: false }).tone, 'warning');
  assert.equal(view.storageLevel({ canRunManual: false, canRunScheduled: false }).tone, 'danger');
  assert.equal(view.percentWidth(140), '100.0%');
  assert.equal(view.percentWidth(-3), '0.0%');
  assert.equal(view.describeRetention({ scheduledDaily: 7, scheduledWeekly: 4, manualLatest: 10, safetyDays: 14 }).length, 4);

  assert.equal(view.isSuperAdmin('super_admin'), true);
  assert.equal(view.isSuperAdmin('admin'), false);
});

test('Backup & Recovery API calls use the server routes, with no secrets in the request', async () => {
  const calls = [];
  axios.defaults.adapter = async (config) => {
    const path = String(config.url).replace('https://api.example.test/api/v1', '');
    if (path === '/auth/csrf-token') return { data: { data: { csrfToken: 'csrf' } }, status: 200, statusText: 'OK', headers: {}, config }; // fetched before writes
    calls.push({ method: config.method, path, params: config.params, body: config.data ? JSON.parse(config.data) : undefined });
    return { data: { data: { ok: true } }, status: 200, statusText: 'OK', headers: {}, config };
  };
  const { adminApiService } = await import('../src/services/adminApiService.js');

  await adminApiService.getBackupHistoryPage({ page: 2, type: 'SHOP' });
  await adminApiService.createShopBackup('64b000000000000000000001');
  await adminApiService.verifyBackup('BACKUP-20261221000000-ABC123');
  await adminApiService.getBackupSettings();
  await adminApiService.updateBackupSchedule(true);
  await adminApiService.updateBackupStorageQuota(1024);
  await adminApiService.previewBackupRetention();
  await adminApiService.applyBackupRetention('APPLY RETENTION');
  await adminApiService.getAdminAlerts({ unreadOnly: true });
  await adminApiService.markAdminAlertRead('64b0000000000000000000aa');

  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'get /admin/backups',
    'post /admin/backups/shop',
    'post /admin/backups/BACKUP-20261221000000-ABC123/verify',
    'get /admin/backups/settings',
    'patch /admin/backups/settings/schedule',
    'patch /admin/backups/settings/storage',
    'get /admin/backups/retention/preview',
    'post /admin/backups/retention/apply',
    'get /admin/alerts',
    'patch /admin/alerts/64b0000000000000000000aa/read',
  ]);
  assert.deepEqual(calls[0].params, { page: 2, limit: 20, type: 'SHOP' });
  assert.deepEqual(calls[1].body, { userId: '64b000000000000000000001' });
  assert.deepEqual(calls[4].body, { enabled: true });
  assert.deepEqual(calls[5].body, { quotaMB: 1024 });
  assert.deepEqual(calls[7].body, { confirmationText: 'APPLY RETENTION' });
  assert.deepEqual(calls[8].params, { unreadOnly: true, limit: 20 });
});

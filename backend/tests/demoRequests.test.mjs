import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { DemoRequest } = await import('../src/modules/subscription/demoRequest.model.js');
const { UserSubscription } = await import('../src/modules/subscription/userSubscription.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { User } = await import('../src/modules/auth/user.model.js');

let server;
let n = 0;
before(async () => { await connectTestDb(); server = await startServer(); });
after(async () => { await server.close(); await closeTestDb(); });

const newShop = async (name) => {
  n += 1;
  const user = await User.create({ ownerName: `Owner ${name}`, mobile: `7${String(n).padStart(9, '0')}`, email: `demo${n}@example.test` });
  await ShopSettings.create({ userId: user._id, shopName: `${name} Agro` });
  return user;
};
const BASE = '/subscriptions/admin/demo-requests';

test('demo requests: shop request, roles, workflow, assignment, notes, history and audit', async () => {
  const [superAdmin, finance, support] = [
    await adminAs(server, 'super_admin', 11), await adminAs(server, 'finance_admin', 12), await adminAs(server, 'support_admin', 13),
  ];
  const shopA = await newShop('Ravi');
  const shopB = await newShop('Lakshmi');
  const asA = await server.signIn(shopA);
  const asB = await server.signIn(shopB);

  // The shop asks for a demo; asking again while it is open returns the same request
  const first = await asA('POST', '/subscriptions/demo-request', { requestedPlan: '3_MONTHS' });
  assert.equal(first.status, 201, first.text);
  const again = await asA('POST', '/subscriptions/demo-request', { requestedPlan: '1_MONTH' });
  assert.equal(String(again.data.demoRequest._id), String(first.data.demoRequest._id));
  await asB('POST', '/subscriptions/demo-request', {});
  const id = first.data.demoRequest._id;

  // Roles: shops and support admins cannot see or change requests
  assert.equal((await asA('GET', BASE)).status, 401);
  assert.equal((await support('GET', BASE)).status, 403);
  assert.equal((await support('PATCH', `${BASE}/${id}/status`, { status: 'CONTACTED' })).status, 403);

  // List: shop details, search, filters, pagination, counts
  const all = await finance('GET', BASE);
  assert.equal(all.status, 200, all.text);
  assert.equal(all.data.pagination.total, 2);
  const row = all.data.demoRequests.find((d) => d._id === id);
  assert.equal(row.shopName, 'Ravi Agro');
  assert.equal(row.userEmail, shopA.email);
  assert.equal(row.userMobile, shopA.mobile);
  assert.equal(row.status, 'PENDING');
  assert.equal(row.statusHistory[0].to, 'PENDING');
  assert.equal(all.data.counts.PENDING, 2);
  assert.deepEqual((await finance('GET', `${BASE}?search=lakshmi`)).data.demoRequests.map((d) => d.shopName), ['Lakshmi Agro']);
  assert.equal((await finance('GET', `${BASE}?limit=1&page=2`)).data.demoRequests.length, 1);
  assert.equal((await finance('GET', `${BASE}?status=BOGUS`)).status, 400);

  // Status changes, with a conflict check
  assert.equal((await finance('PATCH', `${BASE}/${id}/status`, { status: 'APPROVED' })).status, 400, 'approve has its own action');
  assert.match((await finance('PATCH', `${BASE}/${id}/status`, { status: 'SCHEDULED' })).json.message, /date and time/);
  const contacted = await finance('PATCH', `${BASE}/${id}/status`, { status: 'CONTACTED', note: 'Called, will call back' });
  assert.equal(contacted.status, 200, contacted.text);
  assert.equal(contacted.data.demoRequest.status, 'CONTACTED');
  const [r1, r2] = await Promise.all([
    finance('PATCH', `${BASE}/${id}/status`, { status: 'SCHEDULED', expectedStatus: 'CONTACTED', scheduledAt: '2027-01-05T10:30:00.000Z' }),
    superAdmin('PATCH', `${BASE}/${id}/status`, { status: 'REJECTED', expectedStatus: 'CONTACTED' }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  let doc = await DemoRequest.findById(id).lean();
  if (doc.status === 'REJECTED') {
    assert.equal((await finance('PATCH', `${BASE}/${id}/status`, { status: 'SCHEDULED', expectedStatus: 'CONTACTED', scheduledAt: '2027-01-05T10:30:00.000Z' })).status, 409);
    await finance('PATCH', `${BASE}/${id}/status`, { status: 'SCHEDULED', expectedStatus: 'REJECTED', scheduledAt: '2027-01-05T10:30:00.000Z' });
    doc = await DemoRequest.findById(id).lean();
  }
  assert.equal(doc.status, 'SCHEDULED');
  assert.equal(doc.scheduledAt.toISOString(), '2027-01-05T10:30:00.000Z');

  // Assignment: only admins who work on demo requests
  const assignees = (await finance('GET', `${BASE}/assignees`)).data.admins;
  assert.ok(assignees.some((a) => a.name === finance.user.ownerName));
  assert.ok(!assignees.some((a) => a.role === 'support_admin'));
  assert.equal((await finance('PATCH', `${BASE}/${id}/assign`, { adminId: String(support.user._id) })).status, 400);
  assert.equal((await finance('PATCH', `${BASE}/${id}/assign`, { adminId: String(shopB._id) })).status, 400);
  const assigned = await superAdmin('PATCH', `${BASE}/${id}/assign`, { adminId: String(finance.user._id) });
  assert.equal(assigned.data.demoRequest.assignedTo.adminName, finance.user.ownerName);
  assert.deepEqual((await finance('GET', `${BASE}?assigned=me`)).data.demoRequests.map((d) => d._id), [id]);
  assert.equal((await finance('GET', `${BASE}?assigned=unassigned`)).data.demoRequests.length, 1);

  // Internal notes
  assert.equal((await finance('POST', `${BASE}/${id}/notes`, { text: '  ' })).status, 400);
  const noted = await finance('POST', `${BASE}/${id}/notes`, { text: 'Prefers Telugu walkthrough' });
  assert.equal(noted.status, 201);
  assert.equal(noted.data.demoRequest.notes[0].text, 'Prefers Telugu walkthrough');
  assert.equal(noted.data.demoRequest.notes[0].adminName, finance.user.ownerName);

  // Grant the demo: subscription created, request closed, cannot be granted twice
  const approved = await finance('POST', `${BASE}/${id}/approve`, { adminNotes: 'Demo done' });
  assert.equal(approved.status, 200, approved.text);
  const sub = await UserSubscription.findOne({ userId: shopA._id }).lean();
  assert.equal(sub.paymentStatus, 'DEMO');
  assert.equal((await finance('POST', `${BASE}/${id}/approve`, {})).status, 400);
  assert.equal((await finance('POST', `${BASE}/${id}/reject`, {})).status, 400);
  assert.equal((await finance('PATCH', `${BASE}/${id}/status`, { status: 'CONTACTED' })).status, 400);
  const detail = (await finance('GET', `${BASE}/${id}`)).data.demoRequest;
  assert.deepEqual(detail.statusHistory.map((h) => h.to), ['PENDING', 'CONTACTED', ...(r2.status === 200 ? ['REJECTED'] : []), 'SCHEDULED', 'APPROVED']);

  // Audit trail; note text itself is not copied into the audit log
  const actions = (await AdminAuditLog.find({ targetType: 'DEMO_REQUEST', targetId: id }).lean());
  for (const a of ['DEMO_REQUEST_STATUS_CHANGED', 'DEMO_REQUEST_ASSIGNED', 'DEMO_REQUEST_NOTE_ADDED', 'DEMO_REQUEST_APPROVED']) {
    assert.ok(actions.some((x) => x.action === a), a);
  }
  assert.ok(!JSON.stringify(actions).includes('Telugu'));

  // A completed request no longer blocks a new one
  const other = (await finance('GET', `${BASE}?search=lakshmi`)).data.demoRequests[0];
  await finance('PATCH', `${BASE}/${other._id}/status`, { status: 'COMPLETED' });
  const newer = await asB('POST', '/subscriptions/demo-request', {});
  assert.notEqual(String(newer.data.demoRequest._id), String(other._id));
});

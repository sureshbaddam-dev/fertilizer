import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers';
import { buildDraftContent, createBillDraftStore, restoreCartItems } from '../src/utils/billDraft.js';
import { isRejectedByServer } from '../src/utils/apiError.js';

const tick = () => new Promise((r) => { setImmediate(r); });

// Browser storage and browser locks shared by several "tabs"
const createBrowser = () => {
  const map = new Map();
  const held = new Map();
  const storage = {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
  let n = 0;
  const openTab = (overrides = {}) => {
    const mine = new Set();
    const locks = {
      async request(name, _options, callback) {
        if (held.has(name)) return callback(null);
        held.set(name, true);
        mine.add(name);
        try { return await callback({ name }); } finally { held.delete(name); mine.delete(name); }
      },
      async query() { return { held: [...held.keys()].map((name) => ({ name })) }; },
    };
    const store = createBillDraftStore({ getStorage: () => storage, locks, newId: () => `d${(n += 1)}`, now: () => 1000 + n, ...overrides });
    // The browser frees a tab's locks when the tab is closed, reloaded or crashes
    return { store, crash: () => mine.forEach((name) => held.delete(name)) };
  };
  return { map, storage, openTab };
};

const item = (extra = {}) => ({
  id: 'p1', originalProductId: 'p1', name: 'Urea', qty: 2, price: 390, batches: [{ purchaseRate: 240 }], image: 'data:image/png;base64,AAAA', ...extra,
});
const bill = (extra = {}) => buildDraftContent({
  items: [item()], customerMode: 'general', generalName: 'Ravi', generalMobile: '9876543210', generalIdentityPreset: false,
  manualDiscountType: 'amount', manualDiscountValue: '10', paidAmountInput: '500', isPaidAmountCustom: true, paymentMode: 'UPI', notes: 'deliver', ...extra,
});

test('a bill is kept and found again after the page is gone, with everything the user entered', async () => {
  const b = createBrowser();
  const tab = b.openTab();
  assert.equal(tab.store.save('shopA', bill()), true);
  await tick();
  tab.crash();
  const [found, ...more] = await b.openTab().store.findAbandoned('shopA');
  assert.equal(more.length, 0);
  assert.deepEqual(found.content, {
    customer: { type: 'GENERAL', name: 'Ravi', mobile: '9876543210', preset: false },
    items: [{ id: 'p1', name: 'Urea', qty: 2, price: 390, priceEdited: false }],
    discount: { type: 'amount', value: '10' },
    payment: { mode: 'UPI', paid: '500' },
    notes: 'deliver',
  });
});

test('only what is needed is stored: no mobile, address or balance of a saved customer, no purchase rates or images', async () => {
  const b = createBrowser();
  const { store } = b.openTab();
  store.save('shopA', bill({
    customerMode: 'add', selectedCustomer: { _id: 'c1', name: 'Rajesh', mobile: '9000000001', address: 'Main Road', outstandingBalance: 12345, gstin: '37AAAPR1234K1Z9' },
    generalName: 'left over', generalMobile: '9111111111', isPaidAmountCustom: false,
  }));
  const stored = [...b.map.values()].join();
  for (const secret of ['9000000001', 'Main Road', '12345', '37AAAPR', '9111111111', 'left over', 'purchaseRate', 'base64']) {
    assert.ok(!stored.includes(secret), secret);
  }
  const { content } = JSON.parse([...b.map.values()][0]);
  assert.deepEqual(content.customer, { type: 'ADDED', id: 'c1', name: 'Rajesh' });
  assert.equal(content.payment.paid, null, 'an amount the user did not type is worked out again');
});

test('an empty cart is nothing to keep', () => {
  assert.equal(bill({ items: [] }), null);
});

test('each shop sees only its own bill; unreadable and foreign entries are ignored', async () => {
  const b = createBrowser();
  const tab = b.openTab();
  tab.store.save('shopA', bill());
  await tick();
  tab.crash();
  b.map.set('vedixa_bill_draft:shopA:broken', '{not json');
  b.map.set('vedixa_bill_draft:shopA:empty', JSON.stringify({ v: 1, id: 'empty', userId: 'shopA', content: { items: [] } }));
  b.map.set('vedixa_bill_draft:shopA:moved', JSON.stringify({ v: 1, id: 'moved', userId: 'shopB', content: bill() }));
  const other = b.openTab().store;
  assert.equal((await other.findAbandoned('shopB')).length, 0);
  assert.equal((await other.findAbandoned('shop')).length, 0, 'a login that is the start of another one');
  assert.equal((await other.findAbandoned('shopA')).length, 1);
  assert.deepEqual(await other.findAbandoned(undefined), []);
});

test('a bill still open in another tab is not offered, and cannot be taken over', async () => {
  const b = createBrowser();
  const first = b.openTab();
  first.store.save('shopA', bill());
  await tick();
  const second = b.openTab().store;
  assert.equal((await second.findAbandoned('shopA')).length, 0);

  first.crash();
  const [draft] = await second.findAbandoned('shopA');
  const third = b.openTab().store;
  assert.equal(await second.adopt(draft), true);
  assert.equal(await third.adopt(draft), false, 'restored in one tab only');
});

test('two tabs keep two separate bills', async () => {
  const b = createBrowser();
  const tabs = [b.openTab(), b.openTab()];
  tabs[0].store.save('shopA', bill({ notes: 'one' }));
  tabs[1].store.save('shopA', bill({ notes: 'two' }));
  await tick();
  tabs.forEach((t) => t.crash());
  assert.deepEqual((await b.openTab().store.findAbandoned('shopA')).map((d) => d.content.notes).sort(), ['one', 'two']);
});

test('removed only by discard: closing, editing and leaving the page keep it', async () => {
  const b = createBrowser();
  const { store } = b.openTab();
  store.save('shopA', bill());
  await tick();
  store.save('shopA', bill({ notes: 'edited' }));
  assert.equal(b.map.size, 1, 'one entry per bill');
  store.letGo();
  assert.equal(b.map.size, 1);
  await tick();
  const [draft] = await store.findAbandoned('shopA');
  assert.equal(draft.content.notes, 'edited');
  assert.equal(await store.adopt(draft), true);
  store.discard();
  assert.equal(b.map.size, 0);
  store.discard();
});

test('discarding before the browser granted the lock still frees it', async () => {
  const b = createBrowser();
  const { store } = b.openTab();
  store.save('shopA', bill());
  store.discard();
  await tick();
  const again = b.openTab().store;
  assert.equal(await again.adopt({ id: 'd1', userId: 'shopA', content: bill() }), true);
});

test('save attempts survive a reload, so the server can be asked before saving again', async () => {
  const b = createBrowser();
  const tab = b.openTab();
  tab.store.save('shopA', bill());
  tab.store.recordAttempt('K1');
  tab.store.recordAttempt('K1');
  tab.store.recordAttempt('K2');
  tab.store.forgetAttempt('K2');
  await tick();
  tab.crash();
  const { store } = b.openTab();
  const [draft] = await store.findAbandoned('shopA');
  assert.deepEqual(draft.attempts, ['K1']);
  await store.adopt(draft);
  assert.deepEqual(store.attempts, ['K1']);
  store.save('shopA', bill({ notes: 'changed' }));
  assert.deepEqual(JSON.parse([...b.map.values()][0]).attempts, ['K1'], 'editing does not forget them');
});

test('blocked or full storage never breaks billing', async () => {
  const refuse = () => { throw new Error('QuotaExceededError'); };
  for (const getStorage of [refuse, () => ({ length: 0, key: () => null, getItem: () => null, setItem: refuse, removeItem: refuse }), () => undefined]) {
    const store = createBillDraftStore({ getStorage, locks: undefined });
    assert.equal(store.save('shopA', bill()), false);
    store.recordAttempt('K1');
    assert.deepEqual(store.attempts, ['K1'], 'still protected while the page is open');
    assert.deepEqual(await store.findAbandoned('shopA'), []);
    store.discard();
    store.letGo();
  }
});

test('browsers without locks still keep and restore the bill', async () => {
  const b = createBrowser();
  createBillDraftStore({ getStorage: () => b.storage, locks: undefined }).save('shopA', bill());
  const store = createBillDraftStore({ getStorage: () => b.storage, locks: undefined });
  const [draft] = await store.findAbandoned('shopA');
  assert.equal(await store.adopt(draft), true);
});

test('restored lines: typed prices stay, other prices are today\'s price and the change is reported', () => {
  const { items, priceChanges } = restoreCartItems(
    [{ id: 'p1', name: 'Urea', qty: 3, price: 390, priceEdited: false }, { id: 'p2', name: 'DAP', qty: 1, price: 1200, priceEdited: true }, { id: 'gone', name: 'Gone', qty: '', price: 50, priceEdited: false }],
    [{ productId: 'p1', productName: 'Urea 45kg', unitPrice: 410, totalStockAvailable: 2, gstRate: 5, discVal: 10, discType: 'Amount', unitName: 'Bag' }, { productId: 'p2', unitPrice: 1200, totalStockAvailable: 9 }]
  );
  assert.deepEqual(items.map((i) => [i.id, i.qty, i.price, Boolean(i.priceEdited), i.currentStock]), [['p1', 3, 410, false, 2], ['p2', 1, 1200, true, 9], ['gone', 1, 50, false, undefined]]);
  assert.deepEqual([items[0].gstRate, items[0].discVal, items[0].discType], [5, 10, 'Amount']);
  assert.deepEqual(priceChanges, [{ name: 'Urea', from: 390, to: 410 }]);
});

test('only a clear refusal by the server means that nothing was saved', () => {
  for (const s of [400, 401, 403, 404, 409, 422, 429]) assert.equal(isRejectedByServer({ statusCode: s }), true, String(s));
  for (const s of [undefined, 0, 408, 500, 502, 504]) assert.equal(isRejectedByServer({ statusCode: s }), false, String(s));
});

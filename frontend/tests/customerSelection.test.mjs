import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_ATTRIBUTE,
  GENERAL_CUSTOMER_NAME,
  billingNavigation,
  isEmptyAreaTarget,
  isGeneralMobileRequired,
  selectableCustomers,
} from '../src/utils/customerSelection.js';

// A tiny stand-in for DOM elements: closest() walks up through parents
const el = (attrs = {}, parent = null) => ({
  attrs,
  parent,
  closest(selector) {
    const attr = selector.replace(/^\[|\]$/g, '');
    for (let node = this; node; node = node.parent) if (attr in node.attrs) return node;
    return null;
  },
});

test('only clicks outside a customer, General Customer and Home count as an empty-area click', () => {
  const root = el();
  const heading = el({}, root);
  const namesArea = el({}, root);
  const customerButton = el({ [ACTION_ATTRIBUTE]: '' }, namesArea);
  const textInsideButton = el({}, customerButton);
  const generalButton = el({ [ACTION_ATTRIBUTE]: '' }, root);
  const generalIcon = el({}, generalButton);
  const homeButton = el({ [ACTION_ATTRIBUTE]: '' }, root);

  assert.equal(isEmptyAreaTarget(root), true, 'background');
  assert.equal(isEmptyAreaTarget(heading), true, 'heading is not a button');
  assert.equal(isEmptyAreaTarget(namesArea), true, 'space between names');
  for (const target of [customerButton, textInsideButton, generalButton, generalIcon, homeButton]) {
    assert.equal(isEmptyAreaTarget(target), false);
  }
  assert.equal(isEmptyAreaTarget(null), false);
  assert.equal(isEmptyAreaTarget({}), false, 'not an element');
});

test('General Customer opens Billing with the General Customer identity; a customer opens Billing with that customer', () => {
  assert.deepEqual(billingNavigation({ type: 'GENERAL' }), {
    to: '/dashboard',
    state: { openBillingDrawer: true, billingCustomer: { type: 'GENERAL' } },
  });
  const customer = { _id: 'c1', name: 'Ramesh Kumar', mobile: '9000000001', outstandingBalance: 150 };
  assert.deepEqual(billingNavigation({ type: 'ADDED', customer }), {
    to: '/dashboard',
    state: { openBillingDrawer: true, billingCustomer: { type: 'ADDED', customer } },
  });
  // A customer without an id can never be billed by mistake under someone else: falls back to General
  assert.equal(billingNavigation({ type: 'ADDED', customer: { name: 'x' } }).state.billingCustomer.type, 'GENERAL');
});

test('the mobile number is optional only for the General Customer identity opened from the selection screen', () => {
  assert.equal(GENERAL_CUSTOMER_NAME, 'General Customer');
  assert.equal(isGeneralMobileRequired({ presetIdentity: true, name: 'General Customer' }), false);
  assert.equal(isGeneralMobileRequired({ presetIdentity: true, name: '  General Customer ' }), false);
  assert.equal(isGeneralMobileRequired({ presetIdentity: true, name: 'Venkat' }), true, 'renamed: back to normal rules');
  assert.equal(isGeneralMobileRequired({ presetIdentity: false, name: 'General Customer' }), true, 'normal New Bill keeps its rules');
});

test('only saved, active customers with a name are listed', () => {
  const api = {
    success: true,
    data: {
      customers: [
        { _id: '1', name: 'Anil Kumar' },
        { _id: '2', name: '   ' },
        { _id: '3', name: 'Inactive', isActive: false },
        { name: 'No id' },
        { _id: '4', name: 'Rajesh' },
      ],
    },
  };
  assert.deepEqual(selectableCustomers(api).map((c) => c.name), ['Anil Kumar', 'Rajesh']);
  assert.deepEqual(selectableCustomers(undefined), []);
  assert.deepEqual(selectableCustomers({ data: {} }), []);
});

test('customers are sorted A-Z, ignoring case, with numbers in natural order', () => {
  const api = { data: { customers: ['venkatesh Agro', 'Anil Kumar', 'Shop 10', 'Rajesh', 'Shop 2', 'anand', 'Ramesh Kumar'].map((name, i) => ({ _id: String(i), name })) } };
  assert.deepEqual(
    selectableCustomers(api).map((c) => c.name),
    ['anand', 'Anil Kumar', 'Rajesh', 'Ramesh Kumar', 'Shop 2', 'Shop 10', 'venkatesh Agro']
  );
  // The API response itself is not reordered
  assert.equal(api.data.customers[0].name, 'venkatesh Agro');
});

// ---- As many rows as fit on the screen, the rest by scrolling --------------------------------------
import { SELECTION_ROWS, selectionColumnCount, selectionLayout } from '../src/utils/customerSelection.js';

const people = (n) => Array.from({ length: n }, (_, i) => ({ _id: String(i), name: `C${String(i).padStart(3, '0')}` }));
const rowsOf = ({ columns, rowCount }) =>
  Array.from({ length: rowCount }, (_, r) => columns.map((col) => col[r]?.name).filter(Boolean));

test('columns follow the screen width: 4 desktop, 3 tablet, 2 phone', () => {
  assert.equal(selectionColumnCount(1920), 4);
  assert.equal(selectionColumnCount(1200), 4);
  assert.equal(selectionColumnCount(1199), 3);
  assert.equal(selectionColumnCount(768), 3);
  assert.equal(selectionColumnCount(767), 2);
  assert.equal(selectionColumnCount(360), 2);
});

test('every customer is laid out exactly once, however long the list (no pages, no limit)', () => {
  assert.equal(SELECTION_ROWS, 4);
  for (const n of [0, 1, 16, 17, 45, 500]) {
    for (const columns of [2, 3, 4]) {
      const layout = selectionLayout(people(n), { columns });
      const names = layout.columns.flat().map((c) => c.name).sort();
      assert.deepEqual(names, people(n).map((c) => c.name));
      assert.ok(layout.columns.length <= columns);
    }
  }
});

test('no fixed row limit: every row that fits the screen shows; only a longer list scrolls', () => {
  const long = selectionLayout(people(45), { columns: 4 });
  assert.equal(long.columns.length, 4);
  assert.equal(long.rowCount, 12);
  assert.equal(long.visibleRows, 12);
  assert.equal(long.scrollable, false);
  // 14 rows fit: all 12 show, no scrollbar
  assert.deepEqual(selectionLayout(people(45), { columns: 4, capacity: 14 }), { ...long, visibleRows: 12, scrollable: false });
  // 9 rows fit: 9 show, the list scrolls for the other 3
  const short = selectionLayout(people(45), { columns: 4, capacity: 9 });
  assert.equal(short.visibleRows, 9);
  assert.equal(short.scrollable, true);
  // Exactly as many rows as fit: no scrollbar
  assert.equal(selectionLayout(people(48), { columns: 4, capacity: 12 }).scrollable, false);
  assert.equal(selectionLayout(people(49), { columns: 4, capacity: 12 }).scrollable, true);
  assert.equal(selectionLayout(people(45), { columns: 2 }).rowCount, 23);
  assert.equal(selectionLayout(people(500), { columns: 4, capacity: 0 }).visibleRows, 1);
});

test('names read A-Z along each row, so the first rows on screen hold the first names', () => {
  const rows = rowsOf(selectionLayout(people(45), { columns: 4 }));
  assert.deepEqual(rows[0], ['C000', 'C001', 'C002', 'C003']);
  assert.deepEqual(rows[1], ['C004', 'C005', 'C006', 'C007']);
  assert.deepEqual(rows.flat(), people(45).map((c) => c.name));
  assert.deepEqual(rows[11], ['C044']);
});

test('a short list uses only the columns it needs, so it stays centred', () => {
  assert.equal(selectionLayout(people(3), { columns: 4 }).columns.length, 1);
  // Spread evenly, like the reference: 3 columns of 3
  assert.deepEqual(selectionLayout(people(9), { columns: 4 }).columns.map((c) => c.length), [3, 3, 3]);
  assert.equal(selectionLayout(people(9), { columns: 4, capacity: 20 }).visibleRows, 3);
  assert.deepEqual(selectionLayout(people(10), { columns: 4 }).columns.map((c) => c.length), [4, 3, 3]);
  assert.deepEqual(selectionLayout(people(13), { columns: 4 }).columns.map((c) => c.length), [4, 3, 3, 3]);
  assert.deepEqual(selectionLayout([], { columns: 4 }), { columns: [[]], rowCount: 0, visibleRows: 1, scrollable: false });
});

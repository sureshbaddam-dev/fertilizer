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

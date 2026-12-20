// The idle timeout never leaves a page with unsaved typing; search boxes and the billing drawer do not count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEditTracker, isTrackedEdit } from '../src/utils/unsavedEdits.js';

const el = (tag, attrs = {}, { ignored = false, connected = true, editable = false } = {}) => ({
  nodeType: 1, tagName: tag.toUpperCase(), type: attrs.type, id: attrs.id || '', isConnected: connected, isContentEditable: editable,
  getAttribute: (k) => attrs[k] ?? null,
  closest: (sel) => (ignored && sel.includes('data-unsaved-tracking') ? {} : null),
});
const fakeDoc = () => {
  const handlers = {};
  return {
    handlers,
    addEventListener: (type, fn) => { (handlers[type] ||= new Set()).add(fn); },
    removeEventListener: (type, fn) => handlers[type]?.delete(fn),
    fire: (type, target, isTrusted = true) => handlers[type]?.forEach((fn) => fn({ type, target, isTrusted })),
  };
};

test('typed form fields count; search and filter boxes, buttons and the billing drawer do not', () => {
  assert.equal(isTrackedEdit(el('input', { type: 'text', name: 'shopName' })), true);
  assert.equal(isTrackedEdit(el('input', { type: 'number' })), true);
  assert.equal(isTrackedEdit(el('input', { type: 'checkbox' })), true);
  assert.equal(isTrackedEdit(el('textarea')), true);
  assert.equal(isTrackedEdit(el('select')), true);
  assert.equal(isTrackedEdit(el('div', {}, { editable: true })), true);
  assert.equal(isTrackedEdit(el('input', { type: 'search' })), false);
  assert.equal(isTrackedEdit(el('input', { type: 'text', placeholder: 'Search products...' })), false);
  assert.equal(isTrackedEdit(el('input', { type: 'text', 'aria-label': 'Filter by date' })), false);
  assert.equal(isTrackedEdit(el('input', { type: 'button' })), false);
  assert.equal(isTrackedEdit(el('input', { type: 'text', name: 'qty' }, { ignored: true })), false);
  assert.equal(isTrackedEdit(el('div')), false);
  assert.equal(isTrackedEdit(null), false);
});

test('unsaved while the edited field is on the page; cleared by submit, by leaving the page, or by closing the modal', () => {
  const doc = fakeDoc();
  const tracker = createEditTracker(doc);
  tracker.start();
  tracker.start(); // no duplicate listeners
  assert.equal(doc.handlers.input.size, 1);
  assert.equal(tracker.hasUnsavedEdits(), false);

  const field = el('input', { type: 'text', name: 'gstNumber' });
  doc.fire('input', field);
  assert.equal(tracker.hasUnsavedEdits(), true);
  doc.fire('submit', {});
  assert.equal(tracker.hasUnsavedEdits(), false);

  doc.fire('change', field);
  assert.equal(tracker.hasUnsavedEdits(), true);
  tracker.reset(); // route changed
  assert.equal(tracker.hasUnsavedEdits(), false);

  const modalField = el('textarea');
  doc.fire('input', modalField);
  assert.equal(tracker.hasUnsavedEdits(), true);
  modalField.isConnected = false; // modal closed
  assert.equal(tracker.hasUnsavedEdits(), false);

  doc.fire('input', el('input', { type: 'text' }), false); // script-made events do not count
  doc.fire('input', el('input', { type: 'search' }));
  assert.equal(tracker.hasUnsavedEdits(), false);

  tracker.stop();
  assert.equal(doc.handlers.input.size, 0);
  assert.equal(doc.handlers.submit.size, 0);
});

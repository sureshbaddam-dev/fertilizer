// Settings > Notifications templates: an edited template is what gets sent; an untouched one keeps the standard message.
import { URL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_LEDGER_TEMPLATE,
  DEFAULT_REMINDER_TEMPLATE,
  customLedgerMessage,
  customReminderMessage,
  customTemplate,
  fillTemplate,
  upiDueLink,
} from '../src/utils/whatsappTemplates.js';

const shop = { shopName: 'Sri Lakshmi Agro Centre', mobile: '9876543210', upiId: 'shop@upi' };

test('the defaults are the same text the server stores for every shop', () => {
  const model = fs.readFileSync(new URL('../../backend/src/modules/settings/models/shopSettings.model.js', import.meta.url), 'utf8');
  const stored = [...model.matchAll(/default:\s*\n?\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\n/g, '\n'));
  assert.ok(stored.includes(DEFAULT_LEDGER_TEMPLATE), 'ledger default differs from the server');
  assert.ok(stored.includes(DEFAULT_REMINDER_TEMPLATE), 'reminder default differs from the server');
});

test('an untouched, empty or Windows-line-ending default counts as not customised', () => {
  assert.equal(customTemplate(DEFAULT_LEDGER_TEMPLATE, DEFAULT_LEDGER_TEMPLATE), null);
  assert.equal(customTemplate(DEFAULT_LEDGER_TEMPLATE.replace(/\n/g, '\r\n') + '  ', DEFAULT_LEDGER_TEMPLATE), null);
  assert.equal(customTemplate('', DEFAULT_LEDGER_TEMPLATE), null);
  assert.equal(customTemplate(undefined, DEFAULT_LEDGER_TEMPLATE), null);
  assert.equal(customTemplate('Hi {{CUSTOMER_NAME}}', DEFAULT_LEDGER_TEMPLATE), 'Hi {{CUSTOMER_NAME}}');
  assert.equal(customLedgerMessage({ shopSettings: { ...shop, ledgerWhatsappTemplate: DEFAULT_LEDGER_TEMPLATE } }), null);
  assert.equal(customReminderMessage({ shopSettings: shop }), null);
});

test('an edited ledger template is filled with the statement figures', () => {
  const msg = customLedgerMessage({
    shopSettings: { ...shop, ledgerWhatsappTemplate: 'Namaste {{CUSTOMER_NAME}} ({{PERIOD}})\nBought ₹{{TOTAL_PURCHASES}}, paid ₹{{TOTAL_PAID}}, due ₹{{OUTSTANDING}}\n{{UPI_PAYMENT_LINK}}\n{{SHOP_NAME}} {{SHOP_MOBILE}}' },
    customerName: 'Ramesh Kumar',
    period: 'December 2026',
    totalPurchases: 125000,
    totalPaid: 25000.5,
    due: 99999.5,
  });
  assert.equal(msg, 'Namaste Ramesh Kumar (December 2026)\nBought ₹1,25,000, paid ₹25,000.5, due ₹99,999.5\nupi://pay?pa=shop@upi&pn=Sri%20Lakshmi%20Agro%20Centre&am=99999.5&cu=INR\nSri Lakshmi Agro Centre 9876543210');
});

test('an edited reminder template is filled; no UPI link without a UPI ID or a due amount', () => {
  const tpl = 'Dear {{CUSTOMER_NAME}}, ₹{{OUTSTANDING}} is due.\n\n{{UPI_PAYMENT_LINK}}\n\nThanks, {{SHOP_NAME}}';
  assert.equal(customReminderMessage({ shopSettings: { ...shop, outstandingReminderTemplate: tpl }, customerName: 'Anil', due: 1500 }),
    'Dear Anil, ₹1,500 is due.\n\nupi://pay?pa=shop@upi&pn=Sri%20Lakshmi%20Agro%20Centre&am=1500&cu=INR\n\nThanks, Sri Lakshmi Agro Centre');
  assert.equal(customReminderMessage({ shopSettings: { ...shop, upiId: '', outstandingReminderTemplate: tpl }, customerName: 'Anil', due: 1500 }),
    'Dear Anil, ₹1,500 is due.\n\nThanks, Sri Lakshmi Agro Centre');
  assert.equal(upiDueLink(shop, 0), '');
});

test('unknown placeholders are left empty, not shown as raw braces', () => {
  assert.equal(fillTemplate('Hi {{CUSTOMER_NAME}} {{NOT_A_FIELD}}!', { CUSTOMER_NAME: 'Rajesh' }), 'Hi Rajesh !');
});

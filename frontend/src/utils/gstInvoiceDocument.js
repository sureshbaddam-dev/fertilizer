// GST tax invoice (A4): one model, built only from what the saved bill holds, used by the printed
// invoice (HTML below), the on-screen preview and the PDF (gstInvoicePdf.js), so all three show the
// same figures. Nothing is recalculated from today's settings: rates, taxable values, CGST/SGST/IGST,
// round-off and totals are the ones stored on the bill. A missing GSTIN, HSN or state is left blank,
// never guessed.

import { escapeHtml } from './escapeHtml.js';
import { toPaise, fromPaise } from './money.js';
import { buildFullShopAddress } from './shopAddress.js';
import { formatInvoiceCustomerAddress } from './statementCalculator.js';

/** GST state codes (the first two digits of a GSTIN). */
export const GST_STATE_CODES = Object.freeze({
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra',
  '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
});

const GSTIN_PATTERN = /^(\d{2})[A-Z0-9]{13}$/;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const has = (v) => v !== undefined && v !== null && v !== '';
const clean = (v) => String(v ?? '').trim();
const sumPaise = (values) => fromPaise(values.reduce((s, v) => s + toPaise(v), 0));

/** Amount with two decimals in Indian grouping, as a CA expects on a tax invoice: 1,23,456.50 */
export const invoiceAmount = (rupees) =>
  fromPaise(toPaise(rupees)).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const rateText = (rate) => `${Number.isInteger(rate) ? rate : Number(rate.toFixed(3))}%`;

// ---- Amount in words (Indian system: thousand, lakh, crore) -------------------------------------------
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

const belowHundred = (n) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`);
const belowThousand = (n) => {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', rest ? belowHundred(rest) : ''].filter(Boolean).join(' ');
};
const indianWords = (n) => {
  if (n === 0) return 'Zero';
  const crore = Math.floor(n / 10000000);
  const lakh = Math.floor(n / 100000) % 100;
  const thousand = Math.floor(n / 1000) % 100;
  const rest = n % 1000;
  return [
    crore ? `${indianWords(crore)} Crore` : '',
    lakh ? `${belowHundred(lakh)} Lakh` : '',
    thousand ? `${belowHundred(thousand)} Thousand` : '',
    rest ? belowThousand(rest) : '',
  ].filter(Boolean).join(' ');
};

/** "Rupees One Thousand Two Hundred Thirty Four and Fifty Paise Only" */
export function amountInWords(rupees) {
  const paise = Math.abs(toPaise(rupees));
  const whole = Math.floor(paise / 100);
  const fraction = paise % 100;
  return `Rupees ${indianWords(whole)}${fraction ? ` and ${belowHundred(fraction)} Paise` : ''} Only`;
}

// ---- Which bills get the GST layout ---------------------------------------------------------------
/** A bill that charged GST on at least one line. Bills without any GST keep the plain invoice layout. */
export function isGstInvoice(invoice) {
  if (!invoice) return false;
  if (num(invoice.taxAmount) > 0 || num(invoice.cgstAmount) + num(invoice.sgstAmount) + num(invoice.igstAmount) > 0) return true;
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  return items.some((it) => num(it.gstRate) > 0 && num(it.gstAmount ?? it.taxAmount) > 0);
}

const stateOf = (gstin, stateName) => {
  const code = GSTIN_PATTERN.exec(gstin)?.[1] || '';
  const name = clean(stateName) || GST_STATE_CODES[code] || '';
  return { state: name, stateCode: code };
};

const formatDate = (raw) => {
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return clean(raw);
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};

/**
 * Everything the GST invoice shows. `customer` is the customer record when the caller has it (used
 * only for bills saved before the GSTIN and state were stored on the bill).
 */
export function buildGstInvoiceModel(invoice = {}, shopSettings = {}, { customer = null, shopName = '' } = {}) {
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const linkedCustomer = invoice.customer || customer || {};

  // GSTINs and states: the values stored on the bill; older bills fall back to the current records
  const sellerGstin = clean(has(invoice.sellerGstin) ? invoice.sellerGstin : shopSettings.gstNumber || shopSettings.gstin).toUpperCase();
  const sellerState = has(invoice.sellerState) ? invoice.sellerState : shopSettings.state;
  const buyerGstin = clean(has(invoice.customerGstin) ? invoice.customerGstin : linkedCustomer.gstin).toUpperCase();
  const buyerState = has(invoice.customerState) ? invoice.customerState : linkedCustomer.state;
  const seller = {
    name: clean(shopSettings.shopName || shopSettings.businessName || shopName) || 'Shop',
    address: buildFullShopAddress(shopSettings).replace(/^-$/, ''),
    phone: clean(shopSettings.whatsappNumber || shopSettings.mobile || shopSettings.phone),
    email: clean(shopSettings.email),
    gstin: sellerGstin,
    ...stateOf(sellerGstin, sellerState),
  };
  const buyer = {
    name: clean(invoice.customerName || linkedCustomer.name) || 'Walk-in Customer',
    mobile: clean(invoice.customerMobile || linkedCustomer.mobile),
    address: formatInvoiceCustomerAddress(invoice, ''),
    gstin: buyerGstin,
    ...stateOf(buyerGstin, buyerState),
  };

  // Intra-state (CGST + SGST) or inter-state (IGST), as the bill was charged
  const interState = invoice.gstType === 'IGST'
    || (num(invoice.igstAmount) > 0 && num(invoice.cgstAmount) + num(invoice.sgstAmount) === 0);
  const supplyParty = interState ? buyer : seller;
  const placeOfSupply = supplyParty.state
    ? `${supplyParty.state}${supplyParty.stateCode ? ` (${supplyParty.stateCode})` : ''}`
    : '';

  const lines = items.map((it, i) => {
    const qty = num(it.quantity ?? it.qty);
    const rate = num(it.unitPrice ?? it.sellingPrice ?? it.price);
    const gross = fromPaise(Math.round(qty * toPaise(rate)));
    const discount = sumPaise([num(it.discountAmount), num(it.billDiscountAmount)]);
    const tax = num(it.gstAmount ?? it.taxAmount);
    const taxable = has(it.taxableAmount) ? num(it.taxableAmount) : sumPaise([gross, -discount, invoice.pricesIncludeGst ? -tax : 0]);
    let cgst = num(it.cgstAmount);
    let sgst = num(it.sgstAmount);
    let igst = num(it.igstAmount);
    // Older lines kept only the line's total GST: show it under the type the bill was charged with
    if (cgst + sgst + igst === 0 && tax > 0) {
      if (interState) igst = tax;
      else {
        const half = Math.ceil(toPaise(tax) / 2);
        cgst = fromPaise(half);
        sgst = fromPaise(toPaise(tax) - half);
      }
    }
    return {
      sno: i + 1,
      name: clean(it.productName || it.name) || 'Item',
      hsn: clean(it.hsnCode),
      qty,
      unit: clean(it.unit || it.unitName),
      rate,
      gross,
      discount,
      taxable,
      gstRate: num(it.gstRate),
      cgst,
      sgst,
      igst,
      total: sumPaise([taxable, cgst, sgst, igst]),
    };
  });

  const lineTotal = (key) => sumPaise(lines.map((l) => l[key]));
  const savedOr = (field, key) => (has(invoice[field]) && (num(invoice[field]) > 0 || lineTotal(key) === 0) ? num(invoice[field]) : lineTotal(key));
  const taxable = has(invoice.taxableAmount) ? num(invoice.taxableAmount) : lineTotal('taxable');
  const cgst = savedOr('cgstAmount', 'cgst');
  const sgst = savedOr('sgstAmount', 'sgst');
  const igst = savedOr('igstAmount', 'igst');
  const grandTotal = num(has(invoice.grandTotal) && num(invoice.grandTotal) > 0 ? invoice.grandTotal : invoice.totalAmount);

  // Tax summary: one row per HSN and rate
  const groups = new Map();
  for (const l of lines) {
    if (l.gstRate <= 0 && l.cgst + l.sgst + l.igst === 0) continue;
    const key = `${l.hsn}|${l.gstRate}`;
    const g = groups.get(key) || { hsn: l.hsn, gstRate: l.gstRate, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
    g.taxable = sumPaise([g.taxable, l.taxable]);
    g.cgst = sumPaise([g.cgst, l.cgst]);
    g.sgst = sumPaise([g.sgst, l.sgst]);
    g.igst = sumPaise([g.igst, l.igst]);
    groups.set(key, g);
  }
  const taxSummary = [...groups.values()].map((g) => ({ ...g, tax: sumPaise([g.cgst, g.sgst, g.igst]) }));

  return {
    title: 'Tax Invoice',
    invoiceNumber: clean(invoice.invoiceNumber) || '-',
    invoiceDate: formatDate(invoice.date || invoice.createdAt || new Date()),
    paymentMode: clean(invoice.paymentMode || invoice.paymentMethod),
    seller,
    buyer,
    interState,
    placeOfSupply,
    pricesIncludeGst: invoice.pricesIncludeGst === true,
    lines,
    totals: {
      gross: lineTotal('gross'),
      discount: lineTotal('discount'),
      taxable,
      cgst,
      sgst,
      igst,
      tax: sumPaise([cgst, sgst, igst]),
      roundOff: num(invoice.roundOff),
      grandTotal,
      received: num(invoice.paidAmount),
      advance: num(invoice.advanceAdjusted ?? invoice.advanceUsed),
      balance: num(has(invoice.dueAmount) ? invoice.dueAmount : invoice.currentDue),
    },
    taxSummary,
    amountInWords: amountInWords(grandTotal),
    notes: clean(invoice.notes),
    cancelled: invoice.status === 'Cancelled',
  };
}

// ---- Printable HTML (A4) --------------------------------------------------------------------------
const e = escapeHtml;
const amt = invoiceAmount;

export function buildGstInvoiceHtml(model) {
  const m = model;
  const igst = m.interState;
  const taxHead = igst
    ? '<th colspan="2" class="c">IGST</th>'
    : '<th colspan="2" class="c">CGST</th><th colspan="2" class="c">SGST</th>';
  const taxSub = igst ? '<th class="r">%</th><th class="r">Amt</th>' : '<th class="r">%</th><th class="r">Amt</th><th class="r">%</th><th class="r">Amt</th>';
  const half = (rate) => rateText(rate / 2);

  const rows = m.lines.map((l) => `
      <tr>
        <td class="c">${l.sno}</td>
        <td class="item">${e(l.name)}</td>
        <td class="c">${e(l.hsn) || '&nbsp;'}</td>
        <td class="r nw">${e(l.qty)}${l.unit ? ` ${e(l.unit)}` : ''}</td>
        <td class="r">${amt(l.rate)}</td>
        <td class="r">${l.discount ? amt(l.discount) : '0.00'}</td>
        <td class="r">${amt(l.taxable)}</td>
        ${igst
          ? `<td class="r">${rateText(l.gstRate)}</td><td class="r">${amt(l.igst)}</td>`
          : `<td class="r">${half(l.gstRate)}</td><td class="r">${amt(l.cgst)}</td><td class="r">${half(l.gstRate)}</td><td class="r">${amt(l.sgst)}</td>`}
        <td class="r b">${amt(l.total)}</td>
      </tr>`).join('');

  const summaryRows = m.taxSummary.map((g) => `
        <tr>
          <td>${e(g.hsn) || '&nbsp;'}</td>
          <td class="r">${amt(g.taxable)}</td>
          ${igst
            ? `<td class="r">${rateText(g.gstRate)}</td><td class="r">${amt(g.igst)}</td>`
            : `<td class="r">${half(g.gstRate)}</td><td class="r">${amt(g.cgst)}</td><td class="r">${half(g.gstRate)}</td><td class="r">${amt(g.sgst)}</td>`}
          <td class="r">${amt(g.tax)}</td>
        </tr>`).join('');
  const t = m.totals;
  const summaryTotal = `
        <tr class="tot">
          <td>Total</td>
          <td class="r">${amt(sumPaise(m.taxSummary.map((g) => g.taxable)))}</td>
          ${igst ? `<td></td><td class="r">${amt(t.igst)}</td>` : `<td></td><td class="r">${amt(t.cgst)}</td><td></td><td class="r">${amt(t.sgst)}</td>`}
          <td class="r">${amt(t.tax)}</td>
        </tr>`;

  const party = (label, p) => `
      <div class="party">
        <div class="label">${label}</div>
        <div class="pname">${e(p.name)}</div>
        ${p.address ? `<div>${e(p.address)}</div>` : ''}
        ${p.mobile ? `<div>Phone: ${e(p.mobile)}</div>` : ''}
        ${p.gstin ? `<div><b>GSTIN:</b> ${e(p.gstin)}</div>` : ''}
        ${p.state ? `<div>State: ${e(p.state)}${p.stateCode ? `, Code: ${e(p.stateCode)}` : ''}</div>` : ''}
      </div>`;

  const totalRow = (label, value, cls = '') => `<tr class="${cls}"><td>${label}</td><td class="r">${value}</td></tr>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Tax Invoice ${e(m.invoiceNumber)}</title>
<style>
  @page { size: A4 portrait; margin: 10mm 10mm 12mm; @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8px Arial, sans-serif; color: #64748b; } }
  * { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font: 9.5px/1.35 "Segoe UI", Arial, Helvetica, sans-serif; color: #0f172a; background: #fff; }
  .doc { width: 100%; max-width: 190mm; margin: 0 auto; }
  .r { text-align: right; } .c { text-align: center; } .b { font-weight: 700; } .nw { white-space: nowrap; }
  .head { display: flex; justify-content: space-between; gap: 12px; border: 1px solid #94a3b8; border-bottom: 0; padding: 8px 10px; }
  .shop { max-width: 62%; }
  .shop .sname { font-size: 15px; font-weight: 800; color: #065f46; margin-bottom: 2px; }
  .title { text-align: right; }
  .title h1 { font-size: 17px; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; }
  .title .cancel { color: #b91c1c; font-weight: 800; margin-top: 2px; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; border: 1px solid #94a3b8; border-bottom: 0; }
  .meta > div { padding: 5px 10px; }
  .meta > div + div { border-left: 1px solid #94a3b8; }
  .kv { display: grid; grid-template-columns: 34mm 1fr; }
  .kv span:nth-child(odd) { color: #475569; }
  .parties { display: grid; grid-template-columns: 1fr; border: 1px solid #94a3b8; border-bottom: 0; }
  .party { padding: 6px 10px; } .party + .party { border-left: 1px solid #94a3b8; }
  .party .label { font-size: 8.5px; color: #475569; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 2px; }
  .party .pname { font-weight: 700; font-size: 11px; }
  table { width: 100%; border-collapse: collapse; }
  .items th, .items td { border: 1px solid #94a3b8; padding: 3px 4px; vertical-align: top; }
  .items thead th { background: #ecfdf5; font-size: 8.5px; font-weight: 700; }
  .items tbody tr { break-inside: avoid; page-break-inside: avoid; }
  .items .item { word-break: break-word; }
  .items tfoot td { font-weight: 700; background: #f8fafc; }
  .bottom { display: grid; grid-template-columns: 1fr 72mm; border: 1px solid #94a3b8; border-top: 0; break-inside: avoid; page-break-inside: avoid; }
  .bottom > div { padding: 6px 10px; } .bottom > div + div { border-left: 1px solid #94a3b8; }
  .words { margin-bottom: 6px; } .words b { display: block; color: #475569; font-weight: 600; }
  .sum th, .sum td { border: 1px solid #cbd5e1; padding: 2px 4px; font-size: 8.5px; }
  .sum th { background: #f1f5f9; } .sum .tot td { font-weight: 700; }
  .totals td { padding: 2px 0; } .totals .grand td { font-size: 11.5px; font-weight: 800; border-top: 1px solid #94a3b8; padding-top: 4px; }
  .totals .due td { font-weight: 700; }
  .note { margin-top: 5px; color: #475569; }
  .sign { display: grid; grid-template-columns: 1fr 72mm; border: 1px solid #94a3b8; border-top: 0; break-inside: avoid; page-break-inside: avoid; }
  .sign > div { padding: 6px 10px; min-height: 22mm; } .sign > div + div { border-left: 1px solid #94a3b8; text-align: right; display: flex; flex-direction: column; justify-content: space-between; }
  .foot { text-align: center; color: #64748b; font-size: 8px; margin-top: 5px; }
</style>
</head>
<body>
<div class="doc">
  <div class="head">
    <div class="shop">
      <div class="sname">${e(m.seller.name)}</div>
      ${m.seller.address ? `<div>${e(m.seller.address)}</div>` : ''}
      ${m.seller.phone || m.seller.email ? `<div>${[m.seller.phone && `Phone: ${e(m.seller.phone)}`, m.seller.email && `Email: ${e(m.seller.email)}`].filter(Boolean).join(' &nbsp;|&nbsp; ')}</div>` : ''}
      ${m.seller.gstin ? `<div><b>GSTIN:</b> ${e(m.seller.gstin)}</div>` : ''}
      ${m.seller.state ? `<div>State: ${e(m.seller.state)}${m.seller.stateCode ? `, Code: ${e(m.seller.stateCode)}` : ''}</div>` : ''}
    </div>
    <div class="title">
      <h1>${e(m.title)}</h1>
      ${m.cancelled ? '<div class="cancel">CANCELLED</div>' : ''}
    </div>
  </div>
  <div class="meta">
    <div class="kv">
      <span>Invoice No.</span><span class="b">${e(m.invoiceNumber)}</span>
      <span>Invoice Date</span><span>${e(m.invoiceDate)}</span>
      ${m.paymentMode ? `<span>Payment Mode</span><span>${e(m.paymentMode)}</span>` : ''}
    </div>
    <div class="kv">
      <span>Place of Supply</span><span>${e(m.placeOfSupply) || '-'}</span>
      <span>Supply Type</span><span>${m.interState ? 'Inter-state (IGST)' : 'Intra-state (CGST + SGST)'}</span>
    </div>
  </div>
  <div class="parties">
    ${party('Bill To', m.buyer)}
  </div>
  <table class="items">
    <thead>
      <tr>
        <th rowspan="2" class="c" style="width:6mm">#</th>
        <th rowspan="2" style="text-align:left">Item</th>
        <th rowspan="2" class="c">HSN/SAC</th>
        <th rowspan="2" class="r">Qty</th>
        <th rowspan="2" class="r">Rate${m.pricesIncludeGst ? '<br>(incl. GST)' : ''}</th>
        <th rowspan="2" class="r">Discount</th>
        <th rowspan="2" class="r">Taxable Value</th>
        ${taxHead}
        <th rowspan="2" class="r">Amount</th>
      </tr>
      <tr>${taxSub}</tr>
    </thead>
    <tbody>${rows}
    </tbody>
    <tfoot>
      <tr>
        <td colspan="5" class="r">Total</td>
        <td class="r">${amt(t.discount)}</td>
        <td class="r">${amt(t.taxable)}</td>
        ${igst ? `<td></td><td class="r">${amt(t.igst)}</td>` : `<td></td><td class="r">${amt(t.cgst)}</td><td></td><td class="r">${amt(t.sgst)}</td>`}
        <td class="r">${amt(sumPaise([t.taxable, t.tax]))}</td>
      </tr>
    </tfoot>
  </table>
  <div class="bottom">
    <div>
      <div class="words"><b>Amount in words</b>${e(m.amountInWords)}</div>
      ${m.taxSummary.length ? `
      <table class="sum">
        <thead>
          <tr>
            <th rowspan="2" style="text-align:left">HSN/SAC</th><th rowspan="2" class="r">Taxable Value</th>
            ${igst ? '<th colspan="2" class="c">IGST</th>' : '<th colspan="2" class="c">CGST</th><th colspan="2" class="c">SGST</th>'}
            <th rowspan="2" class="r">Total Tax</th>
          </tr>
          <tr>${igst ? '<th class="r">Rate</th><th class="r">Amount</th>' : '<th class="r">Rate</th><th class="r">Amount</th><th class="r">Rate</th><th class="r">Amount</th>'}</tr>
        </thead>
        <tbody>${summaryRows}${summaryTotal}
        </tbody>
      </table>` : ''}
      ${m.pricesIncludeGst ? '<div class="note">Rates include GST; the taxable value is the rate less discount and GST.</div>' : ''}
      ${m.notes ? `<div class="note"><b>Notes:</b> ${e(m.notes)}</div>` : ''}
    </div>
    <div>
      <table class="totals">
        ${totalRow('Total Taxable Value', amt(t.taxable))}
        ${igst ? totalRow('IGST', amt(t.igst)) : `${totalRow('CGST', amt(t.cgst))}${totalRow('SGST', amt(t.sgst))}`}
        ${t.roundOff ? totalRow('Round Off', `${t.roundOff > 0 ? '+' : '-'}${amt(Math.abs(t.roundOff))}`) : ''}
        ${totalRow('Grand Total', `Rs. ${amt(t.grandTotal)}`, 'grand')}
        ${totalRow('Amount Received', amt(t.received))}
        ${t.advance ? totalRow('Advance Adjusted', amt(t.advance)) : ''}
        ${totalRow('Balance Due', amt(t.balance), 'due')}
      </table>
    </div>
  </div>
  <div class="sign">
    <div>
      <div class="label" style="color:#475569">Customer's signature</div>
    </div>
    <div>
      <div>For <b>${e(m.seller.name)}</b></div>
      <div>Authorised Signatory</div>
    </div>
  </div>
  <div class="foot">This is a computer-generated invoice. Powered by VEDIXA ERP.</div>
</div>
</body>
</html>`;
}

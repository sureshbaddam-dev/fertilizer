import { escapeHtml } from './escapeHtml.js';
import { formatAmount } from './money.js';
import { buildFullShopAddress } from './invoicePrintHelper.js';

const rupees = (value) => `Rs. ${formatAmount(value)}`;

/** Printable GST credit note. Every text value is escaped before it goes into the HTML. */
export function buildCreditNoteHtml(creditNote, shopSettings = {}) {
  const e = escapeHtml;
  const isIgst = creditNote.gstType === 'IGST';
  const rows = (creditNote.items || []).map((it, index) => `
    <tr>
      <td>${index + 1}</td>
      <td>${e(it.productName)}${it.hsnCode ? `<br><small>HSN ${e(it.hsnCode)}</small>` : ''}</td>
      <td class="r">${e(it.quantity)} ${e(it.unitName)}</td>
      <td class="r">${rupees(it.unitPrice)}</td>
      <td class="r">${rupees(Number(it.discountAmount) + Number(it.billDiscountAmount || 0))}</td>
      <td class="r">${rupees(it.taxableAmount)}</td>
      <td class="r">${e(it.gstRate)}%</td>
      <td class="r">${rupees(it.gstAmount)}</td>
      <td class="r">${rupees(it.lineTotal)}</td>
    </tr>`).join('');
  const summary = [
    ['Taxable value', rupees(creditNote.taxableAmount)],
    ...(isIgst ? [['IGST', rupees(creditNote.igstAmount)]] : [['CGST', rupees(creditNote.cgstAmount)], ['SGST', rupees(creditNote.sgstAmount)]]),
    ...(Number(creditNote.roundOff) ? [['Round off', `${Number(creditNote.roundOff) > 0 ? '+' : '-'} ${rupees(Math.abs(creditNote.roundOff))}`]] : []),
    ['Credit note total', rupees(creditNote.totalAmount)],
    ['Adjusted against bill due', rupees(creditNote.adjustedAgainstDue)],
    ...(Number(creditNote.refundAmount) > 0 ? [[`Refunded (${e(creditNote.refundMode)})`, rupees(creditNote.refundAmount)]] : []),
    ...(Number(creditNote.creditToAdvance) > 0 ? [['Kept as customer advance', rupees(creditNote.creditToAdvance)]] : []),
  ].map(([label, value]) => `<div class="row"><span>${label}</span><span>${value}</span></div>`).join('');

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Credit Note ${e(creditNote.creditNoteNumber)}</title>
<style>
  body { font-family: Arial, sans-serif; color: #0f172a; margin: 24px; font-size: 12px; }
  h1 { font-size: 18px; margin: 0 0 4px; } h2 { font-size: 14px; margin: 16px 0 6px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  th, td { border: 1px solid #cbd5e1; padding: 5px; text-align: left; vertical-align: top; } th { background: #f1f5f9; }
  .r { text-align: right; } .grid { display: flex; justify-content: space-between; gap: 24px; }
  .summary { margin-left: auto; width: 320px; margin-top: 12px; } .row { display: flex; justify-content: space-between; padding: 3px 0; }
  .row:nth-last-child(1) { font-weight: bold; } small { color: #475569; }
</style></head><body>
  <div class="grid">
    <div>
      <h1>${e(shopSettings.shopName || 'Shop')}</h1>
      <div>${e(buildFullShopAddress(shopSettings))}</div>
      ${shopSettings.gstNumber || shopSettings.gstin ? `<div>GSTIN: ${e(shopSettings.gstNumber || shopSettings.gstin)}</div>` : ''}
      ${shopSettings.mobile ? `<div>Phone: ${e(shopSettings.mobile)}</div>` : ''}
    </div>
    <div class="r">
      <h1>CREDIT NOTE</h1>
      <div>No: <b>${e(creditNote.creditNoteNumber)}</b></div>
      <div>Date: ${e(new Date(creditNote.date).toLocaleDateString('en-IN'))}</div>
      <div>Against invoice: <b>${e(creditNote.invoiceNumber)}</b>${creditNote.invoiceDate ? ` dated ${e(new Date(creditNote.invoiceDate).toLocaleDateString('en-IN'))}` : ''}</div>
    </div>
  </div>
  <h2>Customer</h2>
  <div>${e(creditNote.customerName)}${creditNote.customerMobile ? ` · ${e(creditNote.customerMobile)}` : ''}</div>
  <div>Reason: ${e(creditNote.reason)}</div>
  <table>
    <thead><tr><th>#</th><th>Item</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Discount</th><th class="r">Taxable</th><th class="r">GST</th><th class="r">GST amt</th><th class="r">Amount</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="summary">${summary}</div>
</body></html>`;
}

export function printCreditNote(creditNote, shopSettings) {
  const iframe = document.createElement('iframe');
  Object.assign(iframe.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: 'none', visibility: 'hidden' });
  document.body.appendChild(iframe);
  const doc = iframe.contentWindow.document;
  doc.open();
  doc.write(buildCreditNoteHtml(creditNote, shopSettings));
  doc.close();
  setTimeout(() => {
    iframe.contentWindow.focus();
    iframe.contentWindow.print();
    setTimeout(() => iframe.remove(), 1000);
  }, 300);
}

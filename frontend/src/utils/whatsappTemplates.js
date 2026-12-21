// WhatsApp message templates edited in Settings > Notifications.
//
// Every shop starts with the default templates below (the server stores the same text). A shop that
// has not edited a template keeps the standard message the app has always sent; once the shop edits
// and saves a template, that text is what gets sent.

export const DEFAULT_LEDGER_TEMPLATE =
  '🌾 {{SHOP_NAME}}\n\nDear {{CUSTOMER_NAME}},\n\nPlease find your ledger statement summary (Period: {{PERIOD}}):\n\nTotal Purchases: ₹ {{TOTAL_PURCHASES}}\nTotal Paid: ₹ {{TOTAL_PAID}}\nOutstanding Amount: ₹ {{OUTSTANDING}}\n\nTo make payment instantly, click the link below:\n{{UPI_PAYMENT_LINK}}\n\nThank you.\n{{SHOP_NAME}}\nPhone: {{SHOP_MOBILE}}';

export const DEFAULT_REMINDER_TEMPLATE =
  '🌾 {{SHOP_NAME}}\n\nDear {{CUSTOMER_NAME}},\n\nThis is a friendly reminder regarding your outstanding bill balance of ₹ {{OUTSTANDING}}.\n\nPayment Link:\n{{UPI_PAYMENT_LINK}}\n\nThank you.\n{{SHOP_NAME}}\nPhone: {{SHOP_MOBILE}}';

const normalise = (text) => String(text ?? '').replace(/\r\n/g, '\n').trim();

/** The shop's own template, or null when it is empty or still the untouched default. */
export function customTemplate(saved, defaultText) {
  const text = normalise(saved);
  if (!text || text === normalise(defaultText)) return null;
  return text;
}

/** Replaces each {{NAME}} with its value; unknown names become empty. Collapses the blank lines left behind. */
export function fillTemplate(template, values = {}) {
  return normalise(
    String(template ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/{{\s*([A-Z_]+)\s*}}/g, (_, key) => (values[key] == null ? '' : String(values[key])))
      .replace(/\n{3,}/g, '\n\n')
  );
}

const amount = (v) => Number(v || 0).toLocaleString('en-IN');

/** UPI link for the amount due, or empty when the shop has no UPI ID or nothing is due. */
export function upiDueLink(shopSettings = {}, due = 0) {
  const upiId = String(shopSettings.upiId || shopSettings.upi || '').trim();
  if (!upiId || !(Number(due) > 0)) return '';
  const shopName = String(shopSettings.upiPayeeName || shopSettings.shopName || shopSettings.name || 'Agri Store').trim();
  return `upi://pay?pa=${upiId}&pn=${encodeURIComponent(shopName)}&am=${Number(due)}&cu=INR`;
}

const shopValues = (shopSettings = {}) => ({
  SHOP_NAME: String(shopSettings.shopName || shopSettings.businessName || shopSettings.name || '').trim(),
  SHOP_MOBILE: String(shopSettings.whatsappNumber || shopSettings.mobile || '').trim(),
  SHOP_WHATSAPP: String(shopSettings.whatsappNumber || shopSettings.mobile || '').trim(),
});

/** Ledger statement text from the shop's edited template, or null to use the standard statement message. */
export function customLedgerMessage({ shopSettings = {}, customerName = '', period = '', totalPurchases = 0, totalPaid = 0, due = 0 }) {
  const template = customTemplate(shopSettings.ledgerWhatsappTemplate, DEFAULT_LEDGER_TEMPLATE);
  if (!template) return null;
  return fillTemplate(template, {
    ...shopValues(shopSettings),
    CUSTOMER_NAME: customerName,
    PERIOD: period,
    TOTAL_PURCHASES: amount(totalPurchases),
    TOTAL_PAID: amount(totalPaid),
    OUTSTANDING: amount(due),
    UPI_PAYMENT_LINK: upiDueLink(shopSettings, due),
  });
}

/** Outstanding reminder text from the shop's edited template, or null to use the standard reminder. */
export function customReminderMessage({ shopSettings = {}, customerName = '', due = 0 }) {
  const template = customTemplate(shopSettings.outstandingReminderTemplate, DEFAULT_REMINDER_TEMPLATE);
  if (!template) return null;
  return fillTemplate(template, {
    ...shopValues(shopSettings),
    CUSTOMER_NAME: customerName,
    OUTSTANDING: amount(due),
    UPI_PAYMENT_LINK: upiDueLink(shopSettings, due),
  });
}

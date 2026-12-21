const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Last day to issue a GST credit note for a sale, as set in shop settings ("MM-DD", default
 * 30 November): the first such day after the sale's financial year ends (31 March).
 * Only used to WARN. The date and whether it applies must be confirmed by the shop's CA,
 * so nothing is ever blocked. An empty or invalid setting gives null (no warning).
 */
export const creditNoteDeadline = (saleDate, monthDay = '11-30') => {
  const match = /^(\d{2})-(\d{2})$/.exec(String(monthDay || ''));
  const sale = new Date(saleDate);
  if (!match || Number.isNaN(sale.getTime())) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ist = new Date(sale.getTime() + IST_OFFSET_MS);
  const fyStartYear = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  const year = month >= 4 ? fyStartYear + 1 : fyStartYear + 2;
  // End of that day in India
  return new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - IST_OFFSET_MS);
};

export const isPastCreditNoteDeadline = (saleDate, monthDay = '11-30', now = new Date()) => {
  const deadline = creditNoteDeadline(saleDate, monthDay);
  return deadline ? now.getTime() > deadline.getTime() : false;
};

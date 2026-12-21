/** How a bill is settled. "Credit" means it is left unpaid for now. */
export const INVOICE_PAYMENT_MODES = ['Cash', 'UPI', 'Card', 'Credit', 'Bank Transfer', 'Cheque'];

/** How money is actually received. Credit is not a way to receive money. */
export const RECEIPT_PAYMENT_MODES = ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Cheque'];

/** Money handed over while billing on credit is a cash part payment. */
export const receiptModeForBill = (billPaymentMode) =>
  (RECEIPT_PAYMENT_MODES.includes(billPaymentMode) ? billPaymentMode : 'Cash');

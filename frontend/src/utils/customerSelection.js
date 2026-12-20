// Customer Selection screen: layout and navigation rules (kept free of React so they can be unit tested).

/** The identity an invoice is saved under when "General Customer" is chosen (same default as the server). */
export const GENERAL_CUSTOMER_NAME = 'General Customer';
export const SELECTION_PATH = '/select-customer';
export const DASHBOARD_PATH = '/dashboard';

/** Marks the elements that do something when clicked; a click anywhere else is an "empty area" click. */
export const ACTION_ATTRIBUTE = 'data-selection-action';

/** True when a click on this element should go to the Dashboard (not on a customer, General Customer or Home). */
export function isEmptyAreaTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return !target.closest(`[${ACTION_ATTRIBUTE}]`);
}

/** Where to go, and with what, to open Billing for the chosen customer. */
export function billingNavigation(selection) {
  if (selection?.type === 'ADDED' && selection.customer?._id) {
    return {
      to: DASHBOARD_PATH,
      state: { openBillingDrawer: true, billingCustomer: { type: 'ADDED', customer: selection.customer } },
    };
  }
  return {
    to: DASHBOARD_PATH,
    state: { openBillingDrawer: true, billingCustomer: { type: 'GENERAL' } },
  };
}

const byName = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Customers the screen can list: saved (ADDED), active ones with a name, sorted A-Z (case ignored). */
export function selectableCustomers(apiResponse) {
  const body = apiResponse?.data ?? apiResponse;
  const list = body?.customers ?? body?.data?.customers ?? (Array.isArray(body) ? body : []);
  return list
    .filter((c) => c && c._id && String(c.name || '').trim() && c.isActive !== false)
    .sort((a, b) => byName.compare(String(a.name).trim(), String(b.name).trim()));
}

/**
 * Billing for a General Customer normally asks for a name and mobile. When the bill was opened from
 * the General Customer button it is saved under the "General Customer" identity, so the mobile is
 * optional, as long as the name is still that identity.
 */
export function isGeneralMobileRequired({ presetIdentity, name }) {
  return !(presetIdentity && String(name || '').trim() === GENERAL_CUSTOMER_NAME);
}

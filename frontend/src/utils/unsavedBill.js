// Whether the billing drawer currently holds a bill that has not been saved. The billing drawer keeps
// this up to date; the inactivity timeout and the "Select Customer" button check it before leaving
// the page, so an unsaved bill is never thrown away (or saved) without the user choosing to.

let unsaved = false;

export function setUnsavedBill(value) {
  unsaved = Boolean(value);
}

export function hasUnsavedBill() {
  return unsaved;
}

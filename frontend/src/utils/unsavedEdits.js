// Unsaved typing on the current page, so the inactivity timeout never navigates away from (and throws
// away) something the user has typed but not saved yet: a Settings form, a purchase entry, a modal.
//
// A field counts once the user has typed into it or changed it, for as long as it is still on the
// page. Closing a modal removes its fields, so its edits stop counting; submitting a form or moving to
// another page clears everything. Search and filter boxes never count (losing them loses nothing),
// and neither does anything inside an element marked data-unsaved-tracking="ignore" (the billing
// drawer, whose unsaved bill is tracked separately and handled with its own prompt).

export const IGNORE_ATTRIBUTE = 'data-unsaved-tracking';

const NOT_EDITS = new Set(['button', 'submit', 'reset', 'image', 'hidden', 'search', 'file']);
const SEARCH_HINT = /search|filter|find/i;

/** True when user input into this element is an edit worth keeping. */
export function isTrackedEdit(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.closest === 'function' && el.closest(`[${IGNORE_ATTRIBUTE}="ignore"]`)) return false;
  const tag = String(el.tagName || '').toLowerCase();
  if (tag === 'input') {
    const type = String(el.type || 'text').toLowerCase();
    if (NOT_EDITS.has(type)) return false;
    const hints = [el.getAttribute?.('placeholder'), el.getAttribute?.('aria-label'), el.getAttribute?.('name'), el.id, el.getAttribute?.('role')];
    return !hints.some((h) => h && SEARCH_HINT.test(String(h)));
  }
  if (tag === 'textarea' || tag === 'select') return true;
  return el.isContentEditable === true;
}

export function createEditTracker(doc = globalThis.document) {
  const edited = new Set();
  const onInput = (e) => {
    if (e.isTrusted === false) return;
    if (isTrackedEdit(e.target)) edited.add(e.target);
  };
  const onSubmit = () => edited.clear();
  let started = false;
  return {
    start() {
      if (started || !doc) return;
      started = true;
      doc.addEventListener('input', onInput, true);
      doc.addEventListener('change', onInput, true);
      doc.addEventListener('submit', onSubmit, true);
    },
    stop() {
      if (!started) return;
      started = false;
      doc.removeEventListener('input', onInput, true);
      doc.removeEventListener('change', onInput, true);
      doc.removeEventListener('submit', onSubmit, true);
      edited.clear();
    },
    /** Forget all edits (the user moved to another page). */
    reset() {
      edited.clear();
    },
    /** True while a field the user edited is still on the page. */
    hasUnsavedEdits() {
      for (const el of edited) {
        if (el.isConnected) return true;
        edited.delete(el);
      }
      return false;
    },
  };
}

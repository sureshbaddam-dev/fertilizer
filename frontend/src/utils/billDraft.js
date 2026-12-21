// The unsaved bill, kept in this browser (localStorage) while it is being edited, so a refresh, a tab
// the browser reloaded or an accidental close does not lose it. The user decides what happens to it
// afterwards (restore, later or discard); nothing here ever sends a bill to the server.
//
//  - One entry per shop login and per bill. The login is part of the key and of the content, so one
//    shop never sees another shop's bill on a shared computer.
//  - Only what cannot be fetched again is stored: for a saved customer the id and name (no mobile,
//    address or balance), for products the id, name and quantity, and a price (checked again on restore).
//  - While a tab holds a bill it also holds a browser lock for it. The browser frees the lock when the
//    tab goes away, so a bill still open in another tab is never offered for recovery (which could
//    turn it into two bills).
//  - attempts: submission keys of saves whose result is not known. They are checked with the server
//    before the bill can be saved again.
//
// Not a guarantee: private windows, cleared site data, another browser or computer, a full disk, or a
// power cut in the moment of writing can still lose the bill.

const PREFIX = 'vedixa_bill_draft:';
const LOCK_PREFIX = 'vedixa-bill-draft:';
const VERSION = 1;

const text = (value, max = 500) => String(value ?? '').slice(0, max);
const draftKey = (userId, id) => `${PREFIX}${userId}:${id}`;

/** What is stored for a bill. Returns null when there is nothing worth keeping (an empty cart). */
export function buildDraftContent({ items = [], customerMode, selectedCustomer, generalName, generalMobile, generalIdentityPreset, manualDiscountType, manualDiscountValue, paidAmountInput, isPaidAmountCustom, paymentMode, notes }) {
  if (!items.length) return null;
  return {
    customer: customerMode === 'add'
      ? { type: 'ADDED', id: selectedCustomer?._id ? String(selectedCustomer._id) : null, name: text(selectedCustomer?.name) }
      : { type: 'GENERAL', name: text(generalName), mobile: text(generalMobile, 20), preset: Boolean(generalIdentityPreset) },
    items: items.map((i) => ({
      id: String(i.originalProductId || i.id),
      name: text(i.name),
      qty: i.qty,
      price: Number(i.price) || 0,
      priceEdited: Boolean(i.priceEdited),
    })),
    discount: { type: manualDiscountType === 'percentage' ? 'percentage' : 'amount', value: text(manualDiscountValue, 20) },
    payment: { mode: text(paymentMode, 30), paid: isPaidAmountCustom ? text(paidAmountInput, 20) : null },
    notes: text(notes, 2000),
  };
}

const isValidDraft = (d, userId) =>
  d?.v === VERSION && d.userId === userId && typeof d.id === 'string'
  && Array.isArray(d.content?.items) && d.content.items.length > 0
  && d.content.items.every((i) => i && typeof i.id === 'string')
  && Boolean(d.content.customer && d.content.payment && d.content.discount);

/**
 * Cart lines for a recovered bill. Prices the cashier typed are kept; every other line gets today's
 * price from the server's preview (the batch may have changed since), and the differences are listed.
 */
export function restoreCartItems(draftItems, previewItems = []) {
  const priceChanges = [];
  const items = draftItems.map((d) => {
    const now = previewItems.find((p) => String(p.productId) === d.id) || {};
    const currentPrice = Number(now.unitPrice ?? d.price) || 0;
    if (!d.priceEdited && currentPrice !== d.price) priceChanges.push({ name: d.name, from: d.price, to: currentPrice });
    const stock = now.totalStockAvailable;
    return {
      id: d.id,
      originalProductId: d.id,
      name: now.productName || d.name,
      brand: now.brandName || '',
      qty: Number(d.qty) > 0 ? Number(d.qty) : 1,
      price: d.priceEdited ? d.price : currentPrice,
      ...(d.priceEdited ? { priceEdited: true } : {}),
      categoryId: now.categoryId ? String(now.categoryId) : '',
      categoryName: now.categoryName || '',
      unit: now.unitName || 'Bag',
      image: now.image || '',
      currentStock: stock,
      totalStock: stock,
      discVal: now.discVal ?? 0,
      discType: now.discType || 'Percentage',
      discount: now.discVal ?? 0,
      discountType: now.discType || 'Percentage',
      gstRate: now.gstRate ?? 0,
      hsnCode: now.hsnCode || '',
    };
  });
  return { items, priceChanges };
}

export function createBillDraftStore({
  getStorage = () => globalThis.localStorage,
  locks = globalThis.navigator?.locks,
  now = () => Date.now(),
  newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
} = {}) {
  let current = null; // { id, userId, attempts, content, release }

  const hold = (id) => {
    if (!locks?.request) return Promise.resolve({ ok: true, release: () => {} });
    return new Promise((resolve) => {
      locks.request(LOCK_PREFIX + id, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve({ ok: false });
          return undefined;
        }
        return new Promise((release) => { resolve({ ok: true, release }); });
      }).catch(() => resolve({ ok: true, release: () => {} }));
    });
  };

  const write = () => {
    try {
      getStorage().setItem(draftKey(current.userId, current.id), JSON.stringify({
        v: VERSION, id: current.id, userId: current.userId, savedAt: now(), attempts: current.attempts, content: current.content,
      }));
      return true;
    } catch {
      return false; // storage blocked or full: billing goes on, the bill is just not backed up
    }
  };

  const remove = (userId, id) => {
    try {
      getStorage().removeItem(draftKey(userId, id));
    } catch { /* storage blocked: nothing was stored either */ }
  };

  const open = (userId, id, attempts) => {
    const draft = { id, userId, attempts, content: null, release: null, closed: false };
    current = draft;
    return draft;
  };

  return {
    /** Stores the bill as it is now. Returns false when the browser refused to store it. */
    save(userId, content) {
      if (!userId || !content) return true;
      if (current && current.userId !== userId) this.letGo();
      if (!current) {
        const draft = open(userId, newId(), []);
        hold(draft.id).then(({ release }) => {
          if (draft.closed) release?.();
          else draft.release = release;
        });
      }
      current.content = content;
      return write();
    },

    /** The bill was saved, or the user chose to discard it: forget it. */
    discard() {
      if (!current) return;
      const { userId, id } = current;
      this.letGo();
      remove(userId, id);
    },

    /** This page stops working on the bill (it stays stored and can be offered again). */
    letGo() {
      if (!current) return;
      current.closed = true;
      current.release?.();
      current = null;
    },

    /** Earlier save attempts of this bill whose outcome is unknown. */
    get attempts() {
      return current ? [...current.attempts] : [];
    },
    /** Written before the request is sent, so it is known even if the page dies while waiting. */
    recordAttempt(key) {
      if (!current || current.attempts.includes(key)) return;
      current.attempts.push(key);
      write();
    },
    /** The server answered that it did not save this attempt. */
    forgetAttempt(key) {
      if (!current || !current.attempts.includes(key)) return;
      current.attempts = current.attempts.filter((k) => k !== key);
      write();
    },

    /** Bills of this login left behind by a closed or reloaded page, newest first. */
    async findAbandoned(userId) {
      if (!userId) return [];
      const found = [];
      try {
        const storage = getStorage();
        for (let i = 0; i < storage.length; i += 1) {
          const key = storage.key(i);
          if (!key?.startsWith(`${PREFIX}${userId}:`)) continue;
          try {
            const draft = JSON.parse(storage.getItem(key));
            if (isValidDraft(draft, userId) && draftKey(userId, draft.id) === key) found.push(draft);
          } catch { /* unreadable entry: not offered */ }
        }
      } catch {
        return [];
      }
      let held = new Set();
      try {
        const state = await locks?.query?.();
        held = new Set((state?.held || []).map((l) => l.name));
      } catch { /* locks not available */ }
      return found
        .filter((d) => d.id !== current?.id && !held.has(LOCK_PREFIX + d.id))
        .sort((a, b) => Number(b.savedAt) - Number(a.savedAt));
    },

    /** Takes over a stored bill in this page. False when another tab opened it in the meantime. */
    async adopt(draft) {
      const { ok, release } = await hold(draft.id);
      if (!ok) return false;
      this.letGo();
      const opened = open(draft.userId, draft.id, Array.isArray(draft.attempts) ? draft.attempts.map(String) : []);
      opened.content = draft.content;
      opened.release = release;
      return true;
    },

    /** Deletes a stored bill that is not open here (the user chose Discard, or it is saved already). */
    removeAbandoned(draft) {
      remove(draft.userId, draft.id);
    },
  };
}

/** The bill of this page. */
export const billDraft = createBillDraftStore();

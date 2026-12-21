const newKey = () => `IDEMP-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

/**
 * Gives every bill one submission key. Sending the same bill again (after a timeout or a lost reply)
 * reuses its key, so the server returns the bill it already saved instead of creating a second one.
 * A changed bill, or any bill after clear(), gets a new key.
 */
export const createBillKeyTracker = () => {
  let current = null;
  return {
    keyFor(draft) {
      const content = JSON.stringify(draft);
      if (current?.content !== content) {
        current = { content, key: newKey() };
      }
      return current.key;
    },
    clear() {
      current = null;
    },
  };
};

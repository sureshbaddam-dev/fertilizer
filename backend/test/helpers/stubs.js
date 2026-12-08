/**
 * Tiny helpers for unit-testing services without a database.
 *
 * Mongoose models are plain objects with static methods, so tests replace the
 * statics they need (find, create, bulkWrite, ...) and restore them afterwards.
 */

/** A fake mongoose Query: chainable, and resolves to `result` via exec() or await. */
export function query(result) {
  const q = {
    populate: () => q,
    sort: () => q,
    select: () => q,
    lean: () => q,
    session: () => q,
    exec: async () => result,
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
}

/** Collects replaced methods so they can all be restored in afterEach. */
export function createStubber() {
  const restores = [];
  return {
    stub(target, name, impl) {
      const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
      const original = target[name];
      target[name] = impl;
      restores.push(() => {
        if (hadOwn) target[name] = original;
        else delete target[name];
      });
    },
    restoreAll() {
      while (restores.length) restores.pop()();
    },
  };
}

const queues = new Map();

/**
 * Runs tasks with the same key one after another, in the order they arrived.
 * This covers one server process; conflicts between servers are still resolved by the database.
 */
export const runExclusive = async (key, task) => {
  const id = String(key);
  const previous = queues.get(id) || Promise.resolve();
  const current = previous.then(task, task);
  const settled = current.catch(() => {});
  queues.set(id, settled);
  try {
    return await current;
  } finally {
    if (queues.get(id) === settled) queues.delete(id);
  }
};

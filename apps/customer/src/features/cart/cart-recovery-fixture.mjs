import { createHash, randomUUID } from "node:crypto";
export function cartRecoveryFixture() {
  const storage = new Map(), locks = new Map();
  const port = {
    read: async key => storage.get(key) ?? null,
    write: async (key, value) => { storage.set(key, value); },
    remove: async key => { storage.delete(key); },
    lock: async (key, action, signal) => {
      const result = (locks.get(key) ?? Promise.resolve()).then(() => { signal.throwIfAborted(); return action(); });
      const tail = result.then(() => undefined, () => undefined);
      locks.set(key, tail);
      void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
      return result;
    },
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID,
  };
  return { storage, port };
}

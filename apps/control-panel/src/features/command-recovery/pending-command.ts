import { parseJSONDocument } from "@bthwani/http-json";

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** One browser-local recovery mechanism for an immutable original command.
 * The feature owns its existing storage namespace and owner-contract capture.
 * This storage supplies no authority, owner effect, or automatic replay. */
export function createPendingCommandRecovery<T>(key: string, capture: (value: unknown) => T) {
  function read(storage: RecoveryStorage): T | null {
    const raw = storage.getItem(key);
    return raw === null ? null : capture(parseJSONDocument(raw, "integer"));
  }
  function retain(storage: RecoveryStorage, value: T): T {
    const next = capture(value);
    const encoded = JSON.stringify(next);
    const previous = read(storage);
    if (previous !== null && JSON.stringify(previous) !== encoded) throw new Error("PENDING_COMMAND_EXISTS");
    storage.setItem(key, encoded);
    return next;
  }
  function clear(storage: RecoveryStorage, value: T): void {
    const encoded = JSON.stringify(capture(value));
    const previous = read(storage);
    if (previous === null || JSON.stringify(previous) !== encoded) {
      throw new Error("PENDING_COMMAND_CHANGED");
    }
    storage.removeItem(key);
  }
  return { read, retain, clear };
}

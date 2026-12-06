import { parseJSONDocument } from "@bthwani/http-json";

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** One browser-session journal for an immutable original command.
 * Each feature owns its existing namespace and owner-contract capture.
 * Storage is only recovery evidence, not owner authority or proof of an
 * owner effect. A write or removal must be verified before reporting it. */
export function createPendingCommandRecovery<T>(key: string, capture: (value: unknown) => T) {
  function decode(raw: string | null): T | null {
    return raw === null ? null : capture(parseJSONDocument(raw, "integer"));
  }

  function requireCurrent(storage: RecoveryStorage, raw: string | null) {
    if (storage.getItem(key) !== raw) throw new Error("PENDING_COMMAND_CHANGED");
  }

  // Retain the exact previously observed bytes until a verified transition.
  // An acknowledgement failure never triggers automatic replacement or removal.
  function transition(storage: RecoveryStorage, previous: string | null, next: string | null) {
    requireCurrent(storage, previous);
    if (next === null) storage.removeItem(key);
    else storage.setItem(key, next);
    if (storage.getItem(key) !== next) throw new Error("PENDING_COMMAND_UNCONFIRMED");
  }

  function read(storage: RecoveryStorage): T | null {
    return decode(storage.getItem(key));
  }

  function retain(storage: RecoveryStorage, value: T): T {
    const next = capture(value);
    const encoded = JSON.stringify(next);
    const raw = storage.getItem(key);
    const previous = decode(raw);
    if (raw !== null) {
      if (previous === null || JSON.stringify(previous) !== encoded) throw new Error("PENDING_COMMAND_EXISTS");
      // A retry reuses the admitted original, including its historical wire
      // representation; it does not allocate or rewrite a generation.
      requireCurrent(storage, raw);
    } else {
      transition(storage, null, encoded);
    }
    return next;
  }

  function clear(storage: RecoveryStorage, value: T): void {
    const encoded = JSON.stringify(capture(value));
    const raw = storage.getItem(key);
    const previous = decode(raw);
    if (raw === null || previous === null || JSON.stringify(previous) !== encoded) {
      throw new Error("PENDING_COMMAND_CHANGED");
    }
    transition(storage, raw, null);
  }

  return { read, retain, clear };
}

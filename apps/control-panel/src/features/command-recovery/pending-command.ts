import { parseJSONDocument } from "@bthwani/http-json";

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Visit = { refused: boolean };

// Synchronous browser-session storage has one active visit per storage/key
// in this realm, including independently created consumers of that key.
// This is not a cross-document lock or a substitute for owner authorization.
const visits = new WeakMap<RecoveryStorage, Map<string, Visit>>();
function withVisit<T>(storage: RecoveryStorage, key: string, operation: (check: () => void) => T): T {
  let active = visits.get(storage);
  if (!active) {
    active = new Map();
    visits.set(storage, active);
  }
  const previous = active.get(key);
  if (previous) {
    previous.refused = true;
    throw new Error("PENDING_COMMAND_CHANGED");
  }
  const visit = { refused: false };
  active.set(key, visit);
  const check = () => {
    if (visit.refused) throw new Error("PENDING_COMMAND_CHANGED");
  };
  try {
    const result = operation(check);
    check();
    return result;
  } finally {
    active.delete(key);
    if (active.size === 0) visits.delete(storage);
  }
}

/** One browser-session journal for immutable original commands.
 * Features own their existing namespace and owner-contract capture.
 * Every admitted observation and transition must match its exact stored
 * generation. Storage evidence alone never establishes an owner effect. */
export function createPendingCommandRecovery<T>(key: string, capture: (value: unknown) => T) {
  function decode(raw: string | null): T | null {
    return raw === null ? null : capture(parseJSONDocument(raw, "integer"));
  }

  function observe(storage: RecoveryStorage, check: () => void): string | null {
    check();
    const raw = storage.getItem(key);
    check();
    return raw;
  }

  function requireCurrent(storage: RecoveryStorage, raw: string | null, check: () => void) {
    if (observe(storage, check) !== raw) throw new Error("PENDING_COMMAND_CHANGED");
  }

  function transition(storage: RecoveryStorage, previous: string | null, next: string | null, check: () => void) {
    requireCurrent(storage, previous, check);
    if (next === null) storage.removeItem(key);
    else storage.setItem(key, next);
    if (observe(storage, check) !== next) throw new Error("PENDING_COMMAND_UNCONFIRMED");
  }

  function read(storage: RecoveryStorage): T | null {
    return withVisit(storage, key, check => {
      const raw = observe(storage, check);
      const value = decode(raw);
      requireCurrent(storage, raw, check);
      return value;
    });
  }

  function retain(storage: RecoveryStorage, value: T): T {
    return withVisit(storage, key, check => {
      const next = capture(value);
      const encoded = JSON.stringify(next);
      if (typeof encoded !== "string") throw new Error("PENDING_COMMAND_CHANGED");
      const raw = observe(storage, check);
      const previous = decode(raw);
      if (raw !== null) {
        if (previous === null || JSON.stringify(previous) !== encoded) throw new Error("PENDING_COMMAND_EXISTS");
        // A retry preserves the admitted original wire representation.
        requireCurrent(storage, raw, check);
        return previous;
      }
      transition(storage, null, encoded, check);
      return next;
    });
  }

  function clear(storage: RecoveryStorage, value: T): void {
    withVisit(storage, key, check => {
      const encoded = JSON.stringify(capture(value));
      const raw = observe(storage, check);
      const previous = decode(raw);
      if (raw === null || previous === null || JSON.stringify(previous) !== encoded) {
        throw new Error("PENDING_COMMAND_CHANGED");
      }
      transition(storage, raw, null, check);
    });
  }

  return { read, retain, clear };
}

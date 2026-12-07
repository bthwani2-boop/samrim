import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";

export type Coordinate = Readonly<{ latitude: number; longitude: number }>;
export type LocationSelection =
  | { kind: "idle" }
  | { kind: "locating" }
  | { kind: "selected"; pin: Coordinate }
  | { kind: "failed"; message: string };

/** The address form owns this exact editor visit and its authority. */
export type AddressLocationVisit = Readonly<{
  key: number;
  isCurrent: () => boolean;
  select: (pin: Coordinate) => void;
}>;

export const LOCATION_DEADLINE_MS = 15000;

export function copyCoordinate(pin: Coordinate): Coordinate | null {
  const { latitude, longitude } = pin;
  return Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? Object.freeze({ latitude, longitude })
    : null;
}

// Normalize decimal glyphs at the text boundary; never let Number interpret
// radix literals. Preserve exponent notation emitted by String on map pins.
function parseCoordinateText(text: string): number {
  const decimal = text.trim()
    .replace(/^[\u061c\u200e](?=[+\u2212-])/, "")
    .replace(/[\u0660-\u0669\u06f0-\u06f9\u066b\u2212]/g, (glyph) => {
      const code = glyph.charCodeAt(0);
      if (code === 0x066b) return ".";
      if (code === 0x2212) return "-";
      return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
    });
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(decimal) ? Number(decimal) : NaN;
}

export function parseDraftCoordinates(latitude: string, longitude: string): Coordinate | null {
  return copyCoordinate({ latitude: parseCoordinateText(latitude), longitude: parseCoordinateText(longitude) });
}

type LocationAttempt = {
  visit: object;
  ticket: object;
  deadline: HttpDeadline;
  timeoutMessage: string;
  timer: ReturnType<typeof setTimeout>;
};

/** Local selection borrows the original address form's current admission.
 * Mount lifetime alone never authorizes a provider call or private fix.
 * Once denied, a visit cannot be revived by a later foreground observation. */
export function createAddressLocationSelection(initial: Coordinate | null, admit: () => boolean) {
  const initialPin = initial && copyCoordinate(initial);
  const hidden = Object.freeze({ kind: "idle" } as const);
  const initialState = (): LocationSelection => initialPin
    ? Object.freeze({ kind: "selected", pin: initialPin })
    : hidden;
  let state: LocationSelection = hidden;
  let visit: object | null = null;
  let active: LocationAttempt | null = null;
  const listeners = new Set<() => void>();

  function publish(next: LocationSelection) {
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function stopAttempt() {
    if (active) clearTimeout(active.timer);
    active = null;
  }
  function retire() {
    visit = null;
    stopAttempt();
    state = hidden;
  }
  function current(expected: object | null = visit): expected is object {
    if (!expected || visit !== expected) return false;
    let allowed = false;
    try { allowed = admit() === true; } catch { /* unavailable authority fails closed */ }
    if (visit !== expected) return false;
    if (!allowed) retire();
    return allowed;
  }
  function finishFailure(attempt: LocationAttempt, message: string) {
    if (!current(attempt.visit) || active !== attempt) return;
    stopAttempt();
    publish({ kind: "failed", message });
  }
  function admittedAttempt(ticket: object | null): LocationAttempt | null {
    const attempt = active;
    if (!attempt || attempt.ticket !== ticket || !current(attempt.visit) || active !== attempt) return null;
    const remaining = attempt.deadline.remaining();
    if (!current(attempt.visit) || active !== attempt) return null;
    if (remaining > 0) return attempt;
    finishFailure(attempt, attempt.timeoutMessage);
    return null;
  }
  function fail(ticket: object | null, message: string) {
    const attempt = admittedAttempt(ticket);
    if (attempt) finishFailure(attempt, message);
  }
  function select(expected: object, coordinate: Coordinate) {
    if (!current(expected)) return false;
    stopAttempt();
    const selected = { kind: "selected", pin: coordinate } as const;
    publish(selected);
    return current(expected) && state === selected;
  }
  function choose(pin: Coordinate) {
    const expected = visit;
    if (!current(expected)) return false;
    const coordinate = copyCoordinate(pin);
    return coordinate !== null && select(expected, coordinate);
  }

  return {
    getSnapshot: (): LocationSelection => current() ? state : hidden,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    attach() {
      retire();
      const expected = {};
      visit = expected;
      publish(current(expected) ? initialState() : hidden);
      return () => {
        if (visit !== expected) return;
        retire();
        publish(hidden);
      };
    },
    begin(timeoutMessage: string) {
      const expected = visit;
      if (!current(expected) || active) return null;
      const ticket = {};
      const deadline = createHttpDeadline(LOCATION_DEADLINE_MS);
      if (!current(expected) || active) return null;
      const attempt: LocationAttempt = {
        visit: expected, ticket, deadline, timeoutMessage,
        timer: setTimeout(() => finishFailure(attempt, timeoutMessage), LOCATION_DEADLINE_MS),
      };
      active = attempt;
      publish({ kind: "locating" });
      return admittedAttempt(ticket) ? ticket : null;
    },
    isCurrent: (ticket: object | null) => admittedAttempt(ticket) !== null,
    fail,
    choose,
    resolve(ticket: object | null, pin: Coordinate, invalidMessage: string) {
      const attempt = admittedAttempt(ticket);
      if (!attempt) return false;
      const coordinate = copyCoordinate(pin);
      if (admittedAttempt(ticket) !== attempt) return false;
      if (!coordinate) {
        finishFailure(attempt, invalidMessage);
        return false;
      }
      return select(attempt.visit, coordinate);
    },
    confirm(expected: LocationSelection) {
      return current() && state === expected && state.kind === "selected" ? state.pin : null;
    },
  };
}

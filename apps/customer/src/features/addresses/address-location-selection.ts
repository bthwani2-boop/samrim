import { createDeviceReadWindow } from "@bthwani/device-readiness";

export type Coordinate = Readonly<{ latitude: number; longitude: number }>;
export type LocationSelection =
  | { kind: "idle" }
  | { kind: "locating" }
  | { kind: "selected"; pin: Coordinate }
  | { kind: "failed"; message: string };

export const LOCATION_DEADLINE_MS = 15000;

function copyCoordinate(pin: Coordinate): Coordinate | null {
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
  ticket: object;
  withinDeadline: () => boolean;
  timeoutMessage: string;
  timer: ReturnType<typeof setTimeout>;
};

/** Owns the local selection only. No location request or DSH mutation on mount. */
export function createAddressLocationSelection(initial: Coordinate | null) {
  const initialPin = initial && copyCoordinate(initial);
  const initialState = (): LocationSelection => initialPin
    ? Object.freeze({ kind: "selected", pin: initialPin })
    : Object.freeze({ kind: "idle" });
  let state = initialState();
  let visit: object | null = null;
  let active: LocationAttempt | null = null;
  const listeners = new Set<() => void>();
  function publish(next: LocationSelection) {
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function stop() {
    if (active) clearTimeout(active.timer);
    active = null;
  }
  function finishFailure(ticket: object, message: string) {
    if (active?.ticket !== ticket) return;
    stop();
    publish({ kind: "failed", message });
  }
  function isCurrent(ticket: object | null) {
    if (!active || active.ticket !== ticket) return false;
    if (active.withinDeadline()) return true;
    finishFailure(ticket, active.timeoutMessage);
    return false;
  }
  function fail(ticket: object | null, message: string) {
    if (ticket && isCurrent(ticket)) finishFailure(ticket, message);
  }
  function choose(pin: Coordinate) {
    const currentVisit = visit;
    if (!currentVisit) return false;
    const coordinate = copyCoordinate(pin);
    if (!coordinate) return false;
    stop();
    const selected = { kind: "selected", pin: coordinate } as const;
    publish(selected);
    return visit === currentVisit && state === selected;
  }
  return {
    getSnapshot: (): LocationSelection => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    attach() {
      const currentVisit = {};
      stop();
      visit = currentVisit;
      publish(initialState());
      return () => {
        if (visit !== currentVisit) return;
        visit = null;
        stop();
        publish(initialState());
      };
    },
    begin(timeoutMessage: string) {
      if (!visit || active) return null;
      const ticket = {};
      const withinDeadline = createDeviceReadWindow(LOCATION_DEADLINE_MS);
      const timer = setTimeout(() => finishFailure(ticket, timeoutMessage), LOCATION_DEADLINE_MS);
      active = { ticket, withinDeadline, timeoutMessage, timer };
      publish({ kind: "locating" });
      return isCurrent(ticket) ? ticket : null;
    },
    isCurrent,
    fail,
    choose,
    resolve(ticket: object | null, pin: Coordinate, invalidMessage: string) {
      if (!ticket || !isCurrent(ticket)) return false;
      if (!choose(pin)) {
        fail(ticket, invalidMessage);
        return false;
      }
      return true;
    },
    confirm(expected: LocationSelection) {
      return visit && state === expected && state.kind === "selected" ? state.pin : null;
    },
  };
}

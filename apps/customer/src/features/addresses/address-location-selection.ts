export type Coordinate = Readonly<{ latitude: number; longitude: number }>;
export type LocationSelection =
  | { kind: "idle" }
  | { kind: "locating" }
  | { kind: "selected"; pin: Coordinate }
  | { kind: "failed"; message: string };

export const LOCATION_DEADLINE_MS = 15000;

function validCoordinate(pin: Coordinate): boolean {
  return Number.isFinite(pin.latitude) && Number.isFinite(pin.longitude) &&
    Math.abs(pin.latitude) <= 90 && Math.abs(pin.longitude) <= 180;
}

export function parseDraftCoordinates(latitude: string, longitude: string): Coordinate | null {
  if (!latitude.trim() || !longitude.trim()) return null;
  const pin = { latitude: Number(latitude), longitude: Number(longitude) };
  return validCoordinate(pin) ? pin : null;
}

/** Owns the local selection only. No location request or DSH mutation on mount. */
export function createAddressLocationSelection(initial: Coordinate | null) {
  const initialState: LocationSelection = initial && validCoordinate(initial)
    ? { kind: "selected", pin: initial }
    : { kind: "idle" };
  let state: LocationSelection = initialState;
  let attached = false;
  let active: { timer: ReturnType<typeof setTimeout> } | null = null;
  const listeners = new Set<() => void>();
  function publish(next: LocationSelection) {
    state = next;
    for (const listener of listeners) listener();
  }
  function stop() {
    if (active) clearTimeout(active.timer);
    active = null;
  }
  function isCurrent(ticket: object | null) {
    return attached && ticket !== null && active === ticket;
  }
  function fail(ticket: object | null, message: string) {
    if (!isCurrent(ticket)) return;
    stop();
    publish({ kind: "failed", message });
  }
  function choose(pin: Coordinate) {
    if (!attached || !validCoordinate(pin)) return false;
    stop();
    publish({ kind: "selected", pin });
    return true;
  }
  return {
    getSnapshot: (): LocationSelection => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    attach() {
      attached = true;
      publish(initialState);
      return () => {
        attached = false;
        stop();
        publish(initialState);
      };
    },
    begin(timeoutMessage: string) {
      if (!attached || active) return null;
      const ticket = { timer: setTimeout(() => fail(ticket, timeoutMessage), LOCATION_DEADLINE_MS) };
      active = ticket;
      publish({ kind: "locating" });
      return ticket;
    },
    isCurrent,
    fail,
    choose,
    resolve(ticket: object | null, pin: Coordinate, invalidMessage: string) {
      if (!isCurrent(ticket)) return false;
      if (!validCoordinate(pin)) {
        fail(ticket, invalidMessage);
        return false;
      }
      return choose(pin);
    },
    confirm(expected: LocationSelection) {
      return attached && state === expected && state.kind === "selected" ? state.pin : null;
    },
  };
}

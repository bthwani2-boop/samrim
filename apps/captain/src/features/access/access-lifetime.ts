import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";
import { createIdentityExpiryClock } from "@bthwani/identity";

type Visit = object;
type Timer = ReturnType<typeof setTimeout>;
type Request = { visit: Visit; controller: AbortController; deadline: HttpDeadline; timer: Timer };
type Operation<T> = {
  timeout: number;
  start: () => void;
  task: (signal: AbortSignal) => Promise<T>;
  success: (result: T) => void;
  failure: (error: unknown) => void;
  timeoutReached: () => void;
};

// One feature-local owner for Captain presentation lifetimes.
// The platform foreground binder owns interaction admission; this owner never decides credentials or business authority.
export function createCaptainAccessLifetime(reset: () => void,
  activated: (visit: Visit) => void, poll: (visit: Visit) => void, now = createIdentityExpiryClock()) {
  const isLive = (at: number) => Number.isFinite(at) && at > now();
  let binding: object | undefined;
  let visit: Visit | undefined;
  let current: Request | undefined;
  let expiry: Timer | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;

  function owns(expected: Visit) {
    return visit === expected;
  }
  function clearExpiry() {
    clearTimeout(expiry);
    expiry = undefined;
  }
  function scheduleExpiry(expected: Visit, at: number, expired: () => void) {
    if (!owns(expected)) return;
    clearExpiry();
    const instant = now();
    const remaining = Number.isFinite(at) && Number.isFinite(instant) ? Math.max(0, at - instant) : 0;
    expiry = setTimeout(() => {
      if (!owns(expected)) return;
      if (isLive(at)) scheduleExpiry(expected, at, expired);
      else {
        expiry = undefined;
        expired();
      }
    }, Math.min(2_147_483_647, Math.ceil(remaining)));
  }
  function retire(request: Request) {
    if (current !== request) return false;
    current = undefined;
    clearTimeout(request.timer);
    return true;
  }
  function cancel(expected: Visit) {
    const request = current;
    if (request?.visit === expected && retire(request)) request.controller.abort();
  }
  function suspend() {
    const request = current;
    visit = undefined;
    if (request) retire(request);
    clearExpiry();
    clearInterval(periodic);
    periodic = undefined;
    // Withdraw the old scope and all its timers before notifying or aborting.
    try { reset(); }
    finally { request?.controller.abort(); }
  }
  function activate(token: object) {
    if (binding !== token || visit) return;
    const next = {};
    visit = next;
    periodic = setInterval(() => { if (owns(next)) poll(next); }, 30_000);
    activated(next);
  }
  async function run<T>(expected: Visit, operation: Operation<T>) {
    if (!owns(expected) || current) return;
    const controller = new AbortController();
    function timedOut() {
      if (!owns(expected) || !retire(request)) return;
      try { operation.timeoutReached(); }
      finally { controller.abort(); }
    }
    const request: Request = {
      visit: expected, controller, deadline: createHttpDeadline(operation.timeout),
      timer: setTimeout(timedOut, operation.timeout),
    };
    current = request;
    function admit() {
      if (!owns(expected) || current !== request || controller.signal.aborted) return false;
      if (Number.isFinite(now()) && request.deadline.remaining() > 0) return true;
      timedOut();
      return false;
    }
    try {
      operation.start();
      if (!admit()) return;
      const value = await operation.task(controller.signal);
      if (!admit()) return;
      retire(request);
      operation.success(value);
    } catch (error) {
      if (!admit()) return;
      retire(request);
      operation.failure(error);
    }
  }
  return {
    capture: () => visit,
    busy: () => current !== undefined,
    now, isLive, clearExpiry, scheduleExpiry, cancel, run,
    focus(interactive: boolean) {
      const token = {};
      binding = token;
      suspend();
      if (interactive) activate(token);
      return {
        setActive(next: boolean) {
          if (binding !== token || next === Boolean(visit)) return;
          if (next) activate(token);
          else suspend();
        },
        dispose() {
          if (binding !== token) return;
          binding = undefined;
          suspend();
        },
      };
    },
  };
}

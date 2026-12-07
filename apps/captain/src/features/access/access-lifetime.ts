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
  type Binding = { admit: () => boolean };
  let binding: Binding | undefined;
  let visit: Visit | undefined;
  let current: Request | undefined;
  let expiry: Timer | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;

  function visible() {
    return visit !== undefined && binding?.admit() === true;
  }
  function owns(expected: Visit) {
    if (visit !== expected) return false;
    if (visible()) return true;
    suspend();
    return false;
  }
  function capture() {
    const expected = visit;
    return expected && owns(expected) ? expected : undefined;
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
  function activate(token: Binding) {
    if (binding !== token || visit || !token.admit()) return;
    const next = {};
    visit = next;
    periodic = setInterval(() => { if (owns(next)) poll(next); }, 30_000);
    activated(next);
  }
  async function run<T>(expected: Visit, operation: Operation<T>) {
    if (!owns(expected) || current) return;
    const controller = new AbortController();
    const request: Request = {
      visit: expected, controller, deadline: createHttpDeadline(operation.timeout),
      timer: setTimeout(timedOut, operation.timeout),
    };
    current = request;
    const pending = () => owns(expected) && current === request && !controller.signal.aborted;
    const live = () => Number.isFinite(now()) && request.deadline.remaining() > 0;
    const deliveryScope = () => owns(expected) && current === undefined && !controller.signal.aborted;

    // Release the request before notification, but keep its original deadline.
    // Neither a timer nor a sample taken before cleanup authorizes delivery.
    function expireRetired() {
      try {
        if (deliveryScope()) operation.timeoutReached();
      } finally { controller.abort(); }
    }
    function timedOut() {
      if (!pending() || !retire(request)) return;
      expireRetired();
    }

    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      operation.start();
      if (!pending()) return;
      if (!live()) { timedOut(); return; }
      if (!pending()) return;
      outcome = { ok: true, value: await operation.task(controller.signal) };
    } catch (error) {
      outcome = { ok: false, error };
    }

    if (!pending()) return;
    if (!live()) { timedOut(); return; }
    if (!pending() || !retire(request)) return;
    if (!deliveryScope() || !live() || !deliveryScope()) {
      expireRetired();
      return;
    }
    // Delivery callbacks may synchronously reserve a successor. They are not
    // part of the owner's asynchronous task or its failure classification.
    if (outcome.ok) operation.success(outcome.value);
    else operation.failure(outcome.error);
  }
  return {
    capture, visible,
    busy: () => current !== undefined,
    now, isLive, clearExpiry, scheduleExpiry, cancel, run,
    focus(interactive: boolean, admit: () => boolean) {
      const token: Binding = { admit };
      binding = token;
      suspend();
      if (interactive) activate(token);
      return {
        setActive(next: boolean) {
          if (binding !== token) return;
          if (next && token.admit()) activate(token);
          else if (visit) suspend();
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

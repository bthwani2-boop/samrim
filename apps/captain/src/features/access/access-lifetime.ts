import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";
import { createIdentityExpiryClock } from "@bthwani/identity";

type Timer = ReturnType<typeof setTimeout>;
type Binding = { admit: () => boolean; revision: object };
type Request = { controller: AbortController; deadline?: HttpDeadline; timer?: Timer };
type Expiration = { at: number; expired: () => void; timer?: Timer };
type Visit = {
  binding: Binding;
  current: Request | undefined;
  latest: Request | undefined;
  expiry: Expiration | undefined;
  periodic: ReturnType<typeof setInterval> | undefined;
};
type Operation<T> = {
  timeout: number;
  start: () => void;
  task: (signal: AbortSignal) => Promise<T>;
  success: (result: T) => void;
  failure: (error: unknown) => void;
  timeoutReached: () => void;
};

/** A single route presentation lifetime. All resources belong to the exact
 * visit that reserved them, before any clock, timer or callback observation.
 * The platform and owner SDKs retain interaction and business authority. */
export function createCaptainAccessLifetime(reset: () => void,
  activated: (visit: object) => void, poll: (visit: object) => void, now = createIdentityExpiryClock()) {
  let binding: Binding | undefined;
  let visit: Visit | undefined;
  const isLive = (at: number) => Number.isFinite(at) && at > now();

  function visibleVisit(expected: Visit) {
    return visit === expected && binding === expected.binding &&
      expected.binding.admit() === true && visit === expected && binding === expected.binding;
  }
  function visible() {
    const expected = visit;
    return expected !== undefined && visibleVisit(expected);
  }
  function owns(expected: object): expected is Visit {
    const active = visit;
    if (!active || active !== expected) return false;
    if (visibleVisit(active)) return true;
    if (visit === active) suspend();
    return false;
  }
  function capture(): object | undefined {
    const expected = visit;
    return expected && owns(expected) ? expected : undefined;
  }

  function clearExpiry() {
    const active = visit;
    const previous = active?.expiry;
    if (!active || !previous) return;
    active.expiry = undefined;
    clearTimeout(previous.timer);
  }
  function scheduleExpiry(target: object, at: number, expired: () => void) {
    if (!owns(target)) return;
    const expected: Visit = target;
    const previous = expected.expiry;
    const slot: Expiration = { at, expired };
    expected.expiry = slot;
    if (previous) clearTimeout(previous.timer);

    function active() {
      return expected.expiry === slot && owns(expected) && expected.expiry === slot;
    }
    function arm() {
      if (!active()) return;
      const instant = now();
      if (!active()) return;
      const remaining = Number.isFinite(slot.at) && Number.isFinite(instant) ? Math.max(0, slot.at - instant) : 0;
      const timer = setTimeout(() => {
        if (!active()) return;
        const live = isLive(slot.at);
        if (!active()) return;
        if (live) arm();
        else {
          expected.expiry = undefined;
          slot.expired();
        }
      }, Math.min(2_147_483_647, Math.ceil(remaining)));
      if (visit === expected && expected.expiry === slot) slot.timer = timer;
      else clearTimeout(timer);
    }
    arm();
  }

  function retire(expected: Visit, request: Request) {
    if (expected.current !== request) return false;
    expected.current = undefined;
    clearTimeout(request.timer);
    return true;
  }
  function cancel(expected: object) {
    const active = visit;
    if (!active || active !== expected) return;
    const request = active.current;
    if (request && retire(active, request)) request.controller.abort();
  }
  function suspend() {
    const previous = visit;
    visit = undefined;
    const request = previous?.current;
    const expiry = previous?.expiry;
    const periodic = previous?.periodic;
    if (previous) {
      previous.current = undefined;
      previous.latest = undefined;
      previous.expiry = undefined;
      previous.periodic = undefined;
    }
    // Withdraw before any notification or cleanup can admit a successor.
    try { reset(); }
    finally {
      if (request) clearTimeout(request.timer);
      if (expiry) clearTimeout(expiry.timer);
      clearInterval(periodic);
      request?.controller.abort();
    }
  }

  function activate(token: Binding) {
    const revision = token.revision;
    if (binding !== token || visit || token.admit() !== true ||
        binding !== token || visit || token.revision !== revision) return;
    const next: Visit = { binding: token, current: undefined, latest: undefined, expiry: undefined, periodic: undefined };
    visit = next;
    const interval = setInterval(() => { if (owns(next)) poll(next); }, 30_000);
    if (visit !== next) { clearInterval(interval); return; }
    next.periodic = interval;
    if (owns(next)) activated(next);
  }

  async function run<T>(target: object, operation: Operation<T>) {
    if (!owns(target) || target.current) return;
    const expected: Visit = target;
    const controller = new AbortController();
    const request: Request = { controller };
    expected.current = expected.latest = request;
    const pending = () => expected.current === request && owns(expected) &&
      expected.current === request && !controller.signal.aborted;
    const live = () => Number.isFinite(now()) && (request.deadline?.remaining() ?? 0) > 0;
    const deliveryScope = () => expected.latest === request && expected.current === undefined &&
      owns(expected) && expected.latest === request && expected.current === undefined && !controller.signal.aborted;

    function expireRetired() {
      try {
        if (deliveryScope()) operation.timeoutReached();
      } finally { controller.abort(); }
    }
    function timedOut() {
      if (!pending() || !retire(expected, request)) return;
      expireRetired();
    }

    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      request.deadline = createHttpDeadline(operation.timeout);
      if (!pending()) return;
      const remaining = request.deadline.remaining();
      if (!pending()) return;
      if (remaining <= 0) { timedOut(); return; }
      const timer = setTimeout(timedOut, Math.ceil(remaining));
      if (visit !== expected || expected.current !== request) { clearTimeout(timer); return; }
      request.timer = timer;
      if (!pending()) return;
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
    if (!pending() || !retire(expected, request)) return;
    if (!deliveryScope() || !live() || !deliveryScope()) {
      expireRetired();
      return;
    }
    if (outcome.ok) operation.success(outcome.value);
    else operation.failure(outcome.error);
  }

  return {
    capture, visible,
    busy: () => visit?.current !== undefined,
    now, isLive, clearExpiry, scheduleExpiry, cancel, run,
    focus(interactive: boolean, admit: () => boolean) {
      const token: Binding = { admit, revision: {} };
      binding = token;
      suspend();
      if (interactive) activate(token);
      return {
        setActive(next: boolean) {
          if (binding !== token) return;
          if (!next) {
            token.revision = {};
            if (visit) suspend();
            return;
          }
          if (visit && owns(visit)) return;
          activate(token);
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

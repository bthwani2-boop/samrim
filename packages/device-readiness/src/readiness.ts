import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";

type Idle = Readonly<{ kind: "checking" }> | Readonly<{ kind: "opening" }>;
type Failed = Readonly<{ kind: "unavailable" }> | Readonly<{ kind: "settings-failed" }>;
type Ready = Readonly<{ kind: "ready" }>;
export type Reading<R extends Ready> = Idle | Failed | R;

type ReadinessPort<R extends Ready> = Readonly<{
  supported: boolean;
  busy: Idle;
  failure: Failed;
  read: () => Promise<R>;
  command: (reading: Reading<R>) => (() => Promise<unknown>) | null;
}>;
type Binding = Readonly<{ admit: () => boolean }>;
type Visit = Readonly<{ binding: Binding }>;
type ReadAttempt = {
  visit: Visit;
  deadline?: HttpDeadline;
  timer?: ReturnType<typeof setTimeout>;
  resolve: () => void;
};
type NativeCommand = Readonly<{ visit: Visit }>;
const readDeadlineMs = 20_000;

/** A foreground generation owns permission facts and their read attempt.
 * A dispatched native dialog retains its exclusive slot across generations;
 * its outcome never supplies permission facts to another generation. */
export function createReadiness<R extends Ready>(port: ReadinessPort<R>) {
  const initial = Object.freeze({ kind: "checking" } as const);
  let reading: Reading<R> = initial;
  let binding: Binding | null = null;
  let visit: Visit | null = null;
  let attempt: ReadAttempt | null = null;
  let pending: NativeCommand | null = null;
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) listener();
  }
  function publish(next: Reading<R>) {
    if ((next.kind === "checking" || next.kind === "opening") && reading.kind === next.kind) return;
    reading = Object.freeze(next);
    notify();
  }
  function owns(expected: Visit) {
    return visit === expected && binding === expected.binding;
  }
  function visible(expected: Visit) {
    return owns(expected) && expected.binding.admit() && owns(expected);
  }
  function withdraw() {
    const retired = attempt;
    visit = null;
    attempt = null;
    const changed = reading !== initial;
    reading = initial;
    try {
      if (retired) clearTimeout(retired.timer);
    } finally {
      retired?.resolve();
      if (changed && visit === null) notify();
    }
  }
  function admitted(expected: Visit) {
    if (visible(expected)) return true;
    if (owns(expected)) withdraw();
    return false;
  }

  function read(expected: Visit) {
    if (!admitted(expected) || pending || attempt) return;
    return new Promise<void>(resolve => {
      const request: ReadAttempt = { visit: expected, resolve };
      attempt = request;

      function current() {
        return attempt === request && admitted(expected) && attempt === request;
      }
      function finish(candidate: Reading<R>) {
        if (attempt !== request) return;
        // Retire the exact slot before cleanup, then admit only the original
        // generation and presentation after the final monotonic observation.
        const previous = reading;
        attempt = null;
        const stillOwned = () => owns(expected) && attempt === null && pending === null && reading === previous;
        try {
          clearTimeout(request.timer);
          if (!stillOwned() || !admitted(expected) || !stillOwned()) return;
          const timely = (request.deadline?.remaining() ?? 0) > 0;
          if (!stillOwned() || !admitted(expected) || !stillOwned()) return;
          publish(timely ? candidate : { kind: "unavailable" });
        } finally {
          request.resolve();
        }
      }

      try {
        request.deadline = createHttpDeadline(readDeadlineMs);
        if (!current()) return;
        const timer = setTimeout(() => finish({ kind: "unavailable" }), readDeadlineMs);
        if (attempt !== request) { clearTimeout(timer); return; }
        request.timer = timer;
        publish(initial);
        if (!current()) return;
        const timely = request.deadline.remaining() > 0;
        if (!current()) return;
        if (!timely) { finish({ kind: "unavailable" }); return; }
        void port.read().then(finish, () => finish({ kind: "unavailable" }));
      } catch {
        finish({ kind: "unavailable" });
      }
    });
  }

  function activate(owner: Binding) {
    if (binding !== owner || visit || !port.supported || !owner.admit() || binding !== owner || visit) return;
    const next: Visit = { binding: owner };
    visit = next;
    publish(pending ? port.busy : initial);
    if (owns(next)) void read(next);
  }

  function focus(active: boolean, admit: () => boolean) {
    const owner: Binding = { admit };
    binding = owner;
    withdraw();
    if (active) activate(owner);
    return {
      setActive(next: boolean) {
        if (binding !== owner) return;
        if (!next) { withdraw(); return; }
        if (visit) {
          admitted(visit);
          if (binding !== owner || visit) return;
        }
        activate(owner);
      },
      dispose() {
        if (binding !== owner) return;
        binding = null;
        withdraw();
      },
    };
  }

  function actionable(expected: Reading<R>) {
    const current = visit;
    return current && admitted(current) && !pending && !attempt && reading === expected &&
      reading.kind !== "checking" && reading.kind !== "opening" ? current : null;
  }

  async function refresh(expected: Reading<R>) {
    const current = actionable(expected);
    if (current) await read(current);
  }

  async function command(expected: Reading<R>) {
    const current = actionable(expected);
    if (!current) return;
    const action = port.command(expected);
    if (!action || !admitted(current) || pending || attempt || reading !== expected) return;
    const operation: NativeCommand = { visit: current };
    pending = operation;
    let failed = false;
    try {
      publish(port.busy);
      if (pending === operation && admitted(current) && pending === operation) await action();
    } catch {
      failed = true;
    } finally {
      if (pending === operation) pending = null;
    }
    const active = visit;
    if (!active || !admitted(active) || pending || attempt) return;
    if (failed && active === operation.visit) publish({ ...port.failure });
    else await read(active);
  }

  return {
    getSnapshot: () => {
      const current = visit;
      return current && visible(current) ? reading : initial;
    },
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    focus,
    refresh,
    command,
  };
}

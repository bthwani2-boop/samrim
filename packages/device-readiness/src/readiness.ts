import { createHttpDeadline } from "@bthwani/http-json";

type Idle = Readonly<{ kind: "checking" }> | Readonly<{ kind: "opening" }>;
type Failed = Readonly<{ kind: "unavailable" }> | Readonly<{ kind: "settings-failed" }>;
type Ready = Readonly<{ kind: "ready" }>;
export type Reading<R extends Ready> = Idle | Failed | R;
type Scope = { active: boolean; admit: () => boolean; revision: number; cancelRead: (() => void) | null };

type ReadinessPort<R extends Ready> = Readonly<{
  supported: boolean;
  busy: Idle;
  failure: Failed;
  read: () => Promise<R>;
  command: (reading: Reading<R>) => (() => Promise<unknown>) | null;
}>;

const readDeadlineMs = 20_000;

/** Scope owns permission facts; only an admitted native command owns its exclusive slot. */
export function createReadiness<R extends Ready>(port: ReadinessPort<R>) {
  const initial = Object.freeze({ kind: "checking" } as const);
  let reading: Reading<R> = initial;
  let current: Scope | null = null;
  let pending = false;
  const listeners = new Set<() => void>();

  function publish(next: Reading<R>) {
    if ((next.kind === "checking" || next.kind === "opening") && reading.kind === next.kind) return;
    reading = Object.freeze(next);
    for (const notify of listeners) notify();
  }

  function visible(scope: Scope) {
    return current === scope && scope.active && scope.admit();
  }

  function deactivate(scope: Scope) {
    if (current !== scope || !scope.active) return;
    scope.active = false;
    scope.revision++;
    scope.cancelRead?.();
    publish(initial);
  }

  // Observing a live platform denial retires the generation, even before its
  // event arrives. A subsequent sync must acquire fresh permission facts.
  function admitted(scope: Scope) {
    if (visible(scope)) return true;
    deactivate(scope);
    return false;
  }

  async function read(scope: Scope) {
    if (!admitted(scope) || pending || scope.cancelRead) return;
    return new Promise<void>(resolve => {
      const deadline = createHttpDeadline(readDeadlineMs);
      const finish = (next: Reading<R> | null) => {
        if (scope.cancelRead !== cancel) return;
        scope.cancelRead = null;
        clearTimeout(timer);
        // Timer delivery may lag behind native completion. Elapsed time, not
        // the timer callback, determines whether the receipt remains admissible.
        if (next !== null && admitted(scope)) publish(deadline.remaining() > 0 ? next : { kind: "unavailable" });
        resolve();
      };
      const cancel = () => finish(null);
      const timer = setTimeout(() => finish({ kind: "unavailable" }), readDeadlineMs);
      scope.cancelRead = cancel;
      publish(initial);
      // Publishing may synchronously retire the scope. Never start a retired read.
      if (scope.cancelRead === cancel && admitted(scope)) {
        if (deadline.remaining() <= 0) finish({ kind: "unavailable" });
        else void port.read().then(finish, () => finish({ kind: "unavailable" }));
      }
    });
  }

  function focus(active: boolean, admit: () => boolean) {
    current?.cancelRead?.();
    const scope: Scope = { active: port.supported && active && admit(), admit, revision: 0, cancelRead: null };
    current = scope;
    publish(scope.active && pending ? port.busy : initial);
    if (scope.active) void read(scope);
    return {
      setActive(next: boolean) {
        if (current !== scope) return;
        const enabled = port.supported && next && scope.admit();
        if (!enabled) { deactivate(scope); return; }
        if (scope.active) return;
        scope.active = true;
        scope.revision++;
        publish(pending ? port.busy : initial);
        void read(scope);
      },
      dispose() {
        if (current !== scope) return;
        current = null;
        scope.active = false;
        scope.revision++;
        scope.cancelRead?.();
        publish(initial);
      },
    };
  }

  function actionable(expected: Reading<R>) {
    const scope = current;
    return scope && admitted(scope) && !pending && reading === expected &&
      reading.kind !== "checking" && reading.kind !== "opening" ? scope : null;
  }

  async function refresh(expected: Reading<R>) {
    const scope = actionable(expected);
    if (scope) await read(scope);
  }

  async function command(expected: Reading<R>) {
    const scope = actionable(expected);
    if (!scope) return;
    const action = port.command(expected);
    if (!action || !admitted(scope) || reading !== expected) return;
    pending = true;
    const revision = ++scope.revision;
    let failed = false;
    try {
      publish(port.busy);
      // Reserve before notifying listeners, but dispatch only if the same
      // interactive scope and revision survived synchronous publication.
      if (admitted(scope) && scope.revision === revision) await action();
    } catch {
      failed = true;
    } finally {
      pending = false;
    }
    // Dialog results are not permission facts. Re-read only the current active
    // scope; an obsolete failure must not contaminate a replacement focus.
    const active = current;
    if (!active || !admitted(active)) return;
    if (failed && active === scope && active.revision === revision) publish({ ...port.failure });
    else await read(active);
  }

  return {
    getSnapshot: () => current && visible(current) ? reading : initial,
    getServerSnapshot: () => initial,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    focus,
    refresh,
    command,
  };
}

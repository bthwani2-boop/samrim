type Idle = Readonly<{ kind: "checking" }> | Readonly<{ kind: "opening" }>;
type Failed = Readonly<{ kind: "unavailable" }> | Readonly<{ kind: "settings-failed" }>;
type Ready = Readonly<{ kind: "ready" }>;
type Reading<R extends Ready> = Idle | Failed | R;
type Scope = { active: boolean; revision: number };

type ReadinessPort<R extends Ready> = Readonly<{
  supported: boolean;
  busy: Idle;
  failure: Failed;
  read: () => Promise<R>;
  command: (reading: Reading<R>) => (() => Promise<unknown>) | null;
}>;

/** Single focus and native-command lifecycle; facts remain specific to each permission. */
function createReadiness<R extends Ready>(port: ReadinessPort<R>) {
  const initial = Object.freeze({ kind: "checking" } as const);
  let reading: Reading<R> = initial;
  let current: Scope | null = null;
  let pending = false;
  const listeners = new Set<() => void>();

  function publish(next: Reading<R>) {
    if ((next.kind === "checking" || next.kind === "opening") && reading.kind === next.kind) return;
    Object.freeze(next);
    reading = next;
    for (const notify of listeners) notify();
  }

  async function read(scope: Scope) {
    if (current !== scope || !scope.active || pending) return;
    const revision = ++scope.revision;
    publish(initial);
    const stillCurrent = () => current === scope && scope.active && scope.revision === revision;
    try {
      const facts = await port.read();
      if (stillCurrent()) publish(facts);
    } catch {
      if (stillCurrent()) publish({ kind: "unavailable" });
    }
  }

  function focus(active: boolean) {
    const scope: Scope = { active: port.supported && active, revision: 0 };
    current = scope;
    publish(pending ? port.busy : initial);
    if (scope.active) void read(scope);
    return {
      setActive(next: boolean) {
        const enabled = port.supported && next;
        if (current !== scope || scope.active === enabled) return;
        scope.active = enabled;
        scope.revision++;
        publish(pending ? port.busy : initial);
        if (enabled) void read(scope);
      },
      dispose() {
        if (current !== scope) return;
        current = null;
        scope.active = false;
        scope.revision++;
        publish(initial);
      },
    };
  }

  function actionable(expected: Reading<R>) {
    return current?.active && !pending && reading === expected &&
      reading.kind !== "checking" && reading.kind !== "opening" ? current : null;
  }

  async function refresh(expected: Reading<R>) {
    const scope = actionable(expected);
    if (scope) await read(scope);
  }

  async function command(expected: Reading<R>) {
    const scope = actionable(expected);
    if (!scope) return;
    const action = port.command(expected);
    if (!action) return;
    pending = true;
    const revision = ++scope.revision;
    publish(port.busy);
    let failed = false;
    try {
      await action();
    } catch {
      failed = true;
    } finally {
      pending = false;
    }
    // Dialog results are not permission facts. Re-read only the current active
    // scope; an obsolete failure must not contaminate a replacement focus.
    const active = current;
    if (!active?.active) return;
    if (failed && active === scope && active.revision === revision) publish({ ...port.failure });
    else await read(active);
  }

  return {
    getSnapshot: () => reading,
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

type LocationReady = Readonly<{
  kind: "ready"; granted: boolean; canAskAgain: boolean; servicesEnabled: boolean;
}>;
type LocationPort = Readonly<{
  getPermission: () => Promise<Readonly<{ granted: boolean; canAskAgain: boolean }>>;
  getServices: () => Promise<boolean>;
  requestPermission: () => Promise<unknown>;
  openSettings: () => Promise<unknown>;
}>;

/** Foreground device readiness only; never collects a position. */
export function createDeviceLocationController(port: LocationPort) {
  return createReadiness<LocationReady>({
    supported: true,
    busy: { kind: "checking" },
    failure: { kind: "unavailable" },
    async read() {
      const [permission, servicesEnabled] = await Promise.all([port.getPermission(), port.getServices()]);
      return { kind: "ready", granted: permission.granted, canAskAgain: permission.canAskAgain, servicesEnabled };
    },
    command(reading) {
      if (reading.kind !== "ready" || reading.granted) return null;
      return reading.canAskAgain ? port.requestPermission : port.openSettings;
    },
  });
}

type NotificationReady = Readonly<{ kind: "ready"; permission: "granted" | "limited" | "denied" }>;
type NotificationPort = Readonly<{
  platform: string;
  limitedStatuses: readonly number[];
  getPermission: () => Promise<Readonly<{ granted: boolean; ios?: Readonly<{ status: number }> }>>;
  openSettings: () => Promise<unknown>;
}>;

/** Device permission only; no token, delivery, or inbox authority. */
export function createDeviceNotificationController(port: NotificationPort) {
  return createReadiness<NotificationReady>({
    supported: port.platform === "android" || port.platform === "ios",
    busy: { kind: "opening" },
    failure: { kind: "settings-failed" },
    async read() {
      const permission = await port.getPermission();
      const limited = port.platform === "ios" && permission.ios !== undefined &&
        port.limitedStatuses.includes(permission.ios.status);
      return { kind: "ready", permission: limited ? "limited" : permission.granted ? "granted" : "denied" };
    },
    command: () => port.openSettings,
  });
}

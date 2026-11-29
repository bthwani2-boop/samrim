export type DeviceLocationReading =
  | Readonly<{ kind: "checking" }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "ready"; granted: boolean; canAskAgain: boolean; servicesEnabled: boolean }>;

type DeviceLocationPort = Readonly<{
  getPermission: () => Promise<Readonly<{ granted: boolean; canAskAgain: boolean }>>;
  getServices: () => Promise<boolean>;
  requestPermission: () => Promise<unknown>;
  openSettings: () => Promise<unknown>;
}>;

type FocusScope = { active: boolean; revision: number };

/** Own foreground device readiness, not coordinates, assignment or dispatch authority. */
export function createDeviceLocationController(port: DeviceLocationPort) {
  const initial: DeviceLocationReading = Object.freeze({ kind: "checking" });
  let reading: DeviceLocationReading = initial;
  let current: FocusScope | null = null;
  let pending = false;
  const listeners = new Set<() => void>();

  function publish(next: DeviceLocationReading) {
    if (next.kind === "checking" && reading.kind === "checking") return;
    reading = Object.freeze(next);
    for (const notify of listeners) notify();
  }

  async function read(scope: FocusScope) {
    if (current !== scope || !scope.active || pending) return;
    const revision = ++scope.revision;
    publish(initial);
    const stillCurrent = () => current === scope && scope.active && scope.revision === revision;
    try {
      const [permission, servicesEnabled] = await Promise.all([port.getPermission(), port.getServices()]);
      if (stillCurrent()) {
        publish({ kind: "ready", granted: permission.granted, canAskAgain: permission.canAskAgain, servicesEnabled });
      }
    } catch {
      if (stillCurrent()) publish({ kind: "unavailable" });
    }
  }

  function focus(active: boolean) {
    const scope: FocusScope = { active, revision: 0 };
    current = scope;
    publish(initial);
    if (active) void read(scope);
    return {
      setActive(next: boolean) {
        if (current !== scope || scope.active === next) return;
        scope.active = next;
        scope.revision++;
        publish(initial);
        if (next) void read(scope);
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

  function actionable(expected: DeviceLocationReading) {
    return current?.active && !pending && reading === expected && reading.kind !== "checking" ? current : null;
  }

  async function refresh(expected: DeviceLocationReading) {
    const scope = actionable(expected);
    if (scope) await read(scope);
  }

  async function command(expected: DeviceLocationReading) {
    const scope = actionable(expected);
    if (!scope || expected.kind !== "ready" || expected.granted) return;
    pending = true;
    const revision = ++scope.revision;
    publish(initial);
    let failed = false;
    try {
      if (expected.canAskAgain) await port.requestPermission();
      else await port.openSettings();
    } catch {
      failed = true;
    } finally {
      pending = false;
    }
    // Dialog results are not permission facts. Only the current active focus
    // can re-read them; a superseded failure must not mark that focus failed.
    const active = current;
    if (!active?.active) return;
    if (failed && active === scope && active.revision === revision) publish({ kind: "unavailable" });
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

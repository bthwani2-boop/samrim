type Idle = Readonly<{ kind: "checking" }> | Readonly<{ kind: "opening" }>;
type Failed = Readonly<{ kind: "unavailable" }> | Readonly<{ kind: "settings-failed" }>;
type Ready = Readonly<{ kind: "ready" }>;
type Reading<R extends Ready> = Idle | Failed | R;
type Scope = { active: boolean; revision: number; cancelRead: (() => void) | null };

type ReadinessPort<R extends Ready> = Readonly<{
  supported: boolean;
  busy: Idle;
  failure: Failed;
  read: () => Promise<R>;
  command: (reading: Reading<R>) => (() => Promise<unknown>) | null;
}>;

const readDeadlineMs = 20_000;

/** Scope owns permission facts; only an admitted native command owns its exclusive slot. */
function createReadiness<R extends Ready>(port: ReadinessPort<R>) {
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

  async function read(scope: Scope) {
    if (current !== scope || !scope.active || pending || scope.cancelRead) return;
    return new Promise<void>(resolve => {
      const deadline = performance.now() + readDeadlineMs;
      const finish = (next: Reading<R> | null) => {
        if (scope.cancelRead !== cancel) return;
        scope.cancelRead = null;
        clearTimeout(timer);
        // Timer delivery may lag behind native completion. Elapsed time, not
        // the timer callback, determines whether the receipt remains admissible.
        if (next !== null) publish(performance.now() < deadline ? next : { kind: "unavailable" });
        resolve();
      };
      const cancel = () => finish(null);
      const timer = setTimeout(() => finish({ kind: "unavailable" }), readDeadlineMs);
      scope.cancelRead = cancel;
      publish(initial);
      // Publishing may synchronously retire the scope. Never start a retired read.
      if (scope.cancelRead === cancel) {
        if (performance.now() >= deadline) finish({ kind: "unavailable" });
        else void port.read().then(finish, () => finish({ kind: "unavailable" }));
      }
    });
  }

  function focus(active: boolean) {
    current?.cancelRead?.();
    const scope: Scope = { active: port.supported && active, revision: 0, cancelRead: null };
    current = scope;
    publish(scope.active && pending ? port.busy : initial);
    if (scope.active) void read(scope);
    return {
      setActive(next: boolean) {
        const enabled = port.supported && next;
        if (current !== scope || scope.active === enabled) return;
        scope.cancelRead?.();
        scope.active = enabled;
        scope.revision++;
        publish(scope.active && pending ? port.busy : initial);
        if (enabled) void read(scope);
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
    let failed = false;
    try {
      publish(port.busy);
      // Reserve before notifying listeners, but dispatch only if the same
      // interactive scope and revision survived synchronous publication.
      if (current === scope && scope.active && scope.revision === revision) await action();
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
  kind: "ready"; granted: boolean; servicesEnabled: boolean;
  action: "request-permission" | "permission-settings" | "service-settings" | null;
}>;
type LocationPort = Readonly<{
  getPermission: () => Promise<Readonly<{ granted: boolean; canAskAgain: boolean }>>;
  getServices: () => Promise<boolean>;
  requestPermission: () => Promise<unknown>;
  openSettings: () => Promise<unknown>;
  openServicesSettings?: () => Promise<unknown>;
}>;

/** Foreground device readiness only; never collects a position or toggles
 * system settings. The owner admits one explicit action from current facts. */
export function createDeviceLocationController(port: LocationPort) {
  return createReadiness<LocationReady>({
    supported: true,
    busy: { kind: "checking" },
    failure: { kind: "unavailable" },
    async read() {
      const [permission, servicesEnabled] = await Promise.all([
        port.getPermission(),
        port.getServices(),
      ]);
      if (!permission || typeof permission.granted !== "boolean" ||
        typeof permission.canAskAgain !== "boolean" || typeof servicesEnabled !== "boolean") {
        throw new Error("DEVICE_LOCATION_FACTS_INVALID");
      }
      const action: LocationReady["action"] = !permission.granted
        ? permission.canAskAgain ? "request-permission" : "permission-settings"
        : !servicesEnabled && port.openServicesSettings ? "service-settings" : null;
      return { kind: "ready", granted: permission.granted, servicesEnabled, action };
    },
    command(reading) {
      if (reading.kind !== "ready") return null;
      switch (reading.action) {
        case "request-permission": return port.requestPermission;
        case "permission-settings": return port.openSettings;
        case "service-settings": return port.openServicesSettings ?? null;
        case null: return null;
      }
    },
  });
}

type NotificationReady = Readonly<{ kind: "ready"; permission: "granted" | "limited" | "denied" }>;
type NotificationPort = Readonly<{
  platform: string;
  iosAuthorization: Readonly<{
    NOT_DETERMINED: number; DENIED: number; AUTHORIZED: number; PROVISIONAL: number; EPHEMERAL: number;
  }>;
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
      // Expo's iOS-specific authorization status is authoritative, not the root flag.
      if (port.platform === "ios") {
        const status = permission.ios?.status;
        const ios = port.iosAuthorization;
        if (status === ios.PROVISIONAL || status === ios.EPHEMERAL) return { kind: "ready", permission: "limited" };
        if (status === ios.AUTHORIZED) return { kind: "ready", permission: "granted" };
        if (status === ios.NOT_DETERMINED || status === ios.DENIED) return { kind: "ready", permission: "denied" };
        throw new Error("DEVICE_NOTIFICATION_PERMISSION_INVALID");
      }
      if (typeof permission.granted !== "boolean") throw new Error("DEVICE_NOTIFICATION_PERMISSION_INVALID");
      return { kind: "ready", permission: permission.granted ? "granted" : "denied" };
    },
    command: () => port.openSettings,
  });
}

/** Shared notification permission copy, independent of any renderer or account inbox. */
export const deviceNotificationCopy = Object.freeze({
  title: "إشعارات الجهاز",
  settings: "فتح إعدادات التطبيق",
  refresh: "إعادة التحقق",
  scope: "هذه حالة إذن الجهاز فقط، وليست تأكيدًا على تفعيل إشعارات الطلبات أو وصولها.",
});

type NotificationPresentation = Readonly<{
  message: string;
  tone: "secondary" | "warning" | "success";
  feedback: "none" | "polite" | "alert";
  status: "settings-error" | "read-error" | "permission" | null;
  canAct: boolean;
}>;

/** Project the same permission facts and available actions for every app. */
export function describeDeviceNotification(
  reading: Reading<NotificationReady>, supported: boolean,
): NotificationPresentation {
  if (!supported) {
    return { message: "يمكنك إدارة إذن الإشعارات من تطبيق الهاتف.", tone: "secondary", feedback: "none", status: null, canAct: false };
  }
  switch (reading.kind) {
    case "checking":
      return { message: "جارٍ التحقق من إذن الإشعارات…", tone: "secondary", feedback: "polite", status: null, canAct: false };
    case "opening":
      return { message: "جارٍ فتح الإعدادات…", tone: "secondary", feedback: "polite", status: null, canAct: false };
    case "settings-failed":
      return { message: "تعذّر فتح إعدادات التطبيق. حاول مجددًا.", tone: "warning", feedback: "alert", status: "settings-error", canAct: true };
    case "unavailable":
      return { message: "تعذّر التحقق من الإذن. أعد المحاولة.", tone: "warning", feedback: "alert", status: "read-error", canAct: true };
    case "ready":
      switch (reading.permission) {
        case "granted":
          return { message: "إذن الإشعارات ممنوح", tone: "success", feedback: "none", status: "permission", canAct: true };
        case "limited":
          return { message: "إذن الإشعارات محدود", tone: "warning", feedback: "none", status: "permission", canAct: true };
        case "denied":
          return { message: "إذن الإشعارات غير ممنوح", tone: "warning", feedback: "none", status: "permission", canAct: true };
      }
  }
}

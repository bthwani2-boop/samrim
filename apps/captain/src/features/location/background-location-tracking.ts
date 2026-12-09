import { isIdentityActorId } from "@bthwani/identity";

export const CAPTAIN_MISSION_LOCATION_TASK = "bthwani.captain.mission-location.v1";

const assignmentIdPattern = /^[A-Za-z0-9._-]{8,128}$/;

export type CaptainLocationSample = Readonly<{
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  timestampMs: number;
}>;

export type ActiveCaptainMission = Readonly<{
  actorId: string;
  assignmentId: string;
}>;

export type CaptainLocationSampleSink = (
  mission: ActiveCaptainMission,
  sample: CaptainLocationSample,
) => void | Promise<void>;

export type CaptainBackgroundLocationAdapter = Readonly<{
  getForegroundPermissionsAsync: () => Promise<{ granted: boolean }>;
  getBackgroundPermissionsAsync: () => Promise<{ granted: boolean }>;
  hasServicesEnabledAsync: () => Promise<boolean>;
  hasStartedLocationUpdatesAsync: (taskName: string) => Promise<boolean>;
  startLocationUpdatesAsync: (taskName: string, options: Record<string, unknown>) => Promise<void>;
  stopLocationUpdatesAsync: (taskName: string) => Promise<void>;
}>;

export type CaptainTaskManagerAdapter = Readonly<{
  isTaskDefined: (taskName: string) => boolean;
  defineTask: (taskName: string, executor: (body: { data?: unknown; error?: unknown }) => Promise<void>) => void;
}>;

export type StartTrackingOutcome =
  | Readonly<{ status: "started"; assignmentId: string }>
  | Readonly<{ status: "already-running"; assignmentId: string }>
  | Readonly<{ status: "superseded" }>
  | Readonly<{ status: "unsupported" }>
  | Readonly<{ status: "invalid-mission" }>
  | Readonly<{ status: "permission-required"; scope: "foreground" | "background" }>
  | Readonly<{ status: "services-disabled" }>;

export type CaptainMissionLocationSnapshot = Readonly<{
  mission: ActiveCaptainMission | null;
  outcome: StartTrackingOutcome | null;
  lastSample: CaptainLocationSample | null;
  lastSinkError: string | null;
}>;

export function parseCaptainLocationSample(raw: unknown): CaptainLocationSample | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as { coords?: unknown; timestamp?: unknown };
  if (!record.coords || typeof record.coords !== "object") return null;
  const coords = record.coords as { latitude?: unknown; longitude?: unknown; accuracy?: unknown };
  const lat = coords.latitude;
  const lng = coords.longitude;
  const ts = record.timestamp;
  if (
    typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180 ||
    typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0
  ) {
    return null;
  }
  const acc = coords.accuracy;
  const accuracyMeters = typeof acc === "number" && Number.isFinite(acc) && acc >= 0 ? acc : null;
  return Object.freeze({ latitude: lat, longitude: lng, accuracyMeters, timestampMs: ts });
}

function isSupportedNativePlatform(platform: string): platform is "android" | "ios" {
  return platform === "android" || platform === "ios";
}

function isValidMission(actorId: string, assignmentId: string): boolean {
  return isIdentityActorId(actorId) && assignmentIdPattern.test(assignmentId);
}

export function createCaptainMissionLocationController(defaults?: Readonly<{
  location?: CaptainBackgroundLocationAdapter;
  taskManager?: CaptainTaskManagerAdapter;
}>) {
  let generation = 0;
  let activeMission: ActiveCaptainMission | null = null;
  let activeSink: CaptainLocationSampleSink | null = null;
  let activePlatform: "android" | "ios" | null = null;
  let snapshot: CaptainMissionLocationSnapshot = Object.freeze({
    mission: null,
    outcome: null,
    lastSample: null,
    lastSinkError: null,
  });
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  function emit(next: CaptainMissionLocationSnapshot) {
    snapshot = Object.freeze(next);
    for (const listener of listeners) listener();
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  }

  async function resolveLocation(override?: CaptainBackgroundLocationAdapter): Promise<CaptainBackgroundLocationAdapter> {
    return override ?? defaults?.location ?? (await import("expo-location"));
  }

  async function resolveTaskManager(override?: CaptainTaskManagerAdapter): Promise<CaptainTaskManagerAdapter> {
    return override ?? defaults?.taskManager ?? (await import("expo-task-manager"));
  }

  async function stopOsUpdatesIfRunning(api: CaptainBackgroundLocationAdapter): Promise<boolean> {
    if (!await api.hasStartedLocationUpdatesAsync(CAPTAIN_MISSION_LOCATION_TASK)) return false;
    await api.stopLocationUpdatesAsync(CAPTAIN_MISSION_LOCATION_TASK);
    return true;
  }

  async function handleTaskInvocation(body: Readonly<{ data?: unknown; error?: unknown }>) {
    const currentGen = generation;
    const mission = activeMission;
    const sink = activeSink;

    if (body.error) {
      // Permission revocation, disabled services, or OS location error:
      // immediately clear mission binding and stop OS updates so no hidden
      // background collection continues.
      if (currentGen === generation) {
        generation++;
        activeMission = null;
        activeSink = null;
        emit({
          mission: null,
          outcome: { status: "services-disabled" },
          lastSample: null,
          lastSinkError: "location-task-error",
        });
      }
      if (activePlatform) {
        const api = await resolveLocation().catch(() => null);
        if (api) await stopOsUpdatesIfRunning(api).catch(() => {});
      }
      return;
    }

    if (!mission) {
      // Defensive stop: no authorized mission is bound.
      if (activePlatform) {
        const api = await resolveLocation().catch(() => null);
        if (api) await stopOsUpdatesIfRunning(api).catch(() => {});
      }
      return;
    }

    if (!body.data || typeof body.data !== "object") return;
    const locations = (body.data as { locations?: unknown }).locations;
    if (!Array.isArray(locations) || locations.length === 0) return;
    const latest = parseCaptainLocationSample(locations[locations.length - 1]);
    if (!latest || currentGen !== generation) return;

    // Keep only the single latest validated sample for the active mission
    // (no unbounded historical trail).
    emit({
      mission,
      outcome: snapshot.outcome,
      lastSample: latest,
      lastSinkError: null,
    });

    if (sink) {
      try {
        await sink(mission, latest);
      } catch {
        if (currentGen === generation && activeMission?.assignmentId === mission.assignmentId) {
          emit({
            mission,
            outcome: snapshot.outcome,
            lastSample: latest,
            lastSinkError: "delivery-failed",
          });
        }
      }
    }
  }

  async function registerTask(options?: Readonly<{
    platform?: string;
    taskManager?: CaptainTaskManagerAdapter;
  }>): Promise<boolean> {
    if (options?.platform !== undefined && !isSupportedNativePlatform(options.platform)) {
      return false;
    }
    const tm = await resolveTaskManager(options?.taskManager);
    if (tm.isTaskDefined(CAPTAIN_MISSION_LOCATION_TASK)) return false;
    tm.defineTask(CAPTAIN_MISSION_LOCATION_TASK, handleTaskInvocation);
    return true;
  }

  function start(options: Readonly<{
    platform: string;
    actorId: string;
    assignmentId: string;
    onSample?: CaptainLocationSampleSink;
    location?: CaptainBackgroundLocationAdapter;
    taskManager?: CaptainTaskManagerAdapter;
  }>): Promise<StartTrackingOutcome> {
    const requestedGen = ++generation;

    // Immediately invalidate any previous mission binding before awaiting async I/O
    // so late samples from a prior mission cannot leak while switching.
    const sameMission = activeMission !== null &&
      activeMission.actorId === options.actorId &&
      activeMission.assignmentId === options.assignmentId;
    if (!sameMission) {
      activeMission = null;
      activeSink = null;
    }

    return enqueue(async () => {
      if (requestedGen !== generation) return { status: "superseded" };

      if (!isSupportedNativePlatform(options.platform)) {
        emit({ mission: null, outcome: { status: "unsupported" }, lastSample: null, lastSinkError: null });
        return { status: "unsupported" };
      }
      activePlatform = options.platform;

      if (!isValidMission(options.actorId, options.assignmentId)) {
        const api = await resolveLocation(options.location);
        await stopOsUpdatesIfRunning(api);
        if (requestedGen !== generation) return { status: "superseded" };
        emit({ mission: null, outcome: { status: "invalid-mission" }, lastSample: null, lastSinkError: null });
        return { status: "invalid-mission" };
      }

      const api = await resolveLocation(options.location);
      const fg = await api.getForegroundPermissionsAsync();
      if (requestedGen !== generation) return { status: "superseded" };
      if (!fg.granted) {
        await stopOsUpdatesIfRunning(api);
        if (requestedGen !== generation) return { status: "superseded" };
        const outcome: StartTrackingOutcome = { status: "permission-required", scope: "foreground" };
        emit({ mission: null, outcome, lastSample: null, lastSinkError: null });
        return outcome;
      }

      const bg = await api.getBackgroundPermissionsAsync();
      if (requestedGen !== generation) return { status: "superseded" };
      if (!bg.granted) {
        await stopOsUpdatesIfRunning(api);
        if (requestedGen !== generation) return { status: "superseded" };
        const outcome: StartTrackingOutcome = { status: "permission-required", scope: "background" };
        emit({ mission: null, outcome, lastSample: null, lastSinkError: null });
        return outcome;
      }

      if (!await api.hasServicesEnabledAsync()) {
        if (requestedGen !== generation) return { status: "superseded" };
        await stopOsUpdatesIfRunning(api);
        if (requestedGen !== generation) return { status: "superseded" };
        const outcome: StartTrackingOutcome = { status: "services-disabled" };
        emit({ mission: null, outcome, lastSample: null, lastSinkError: null });
        return outcome;
      }
      if (requestedGen !== generation) return { status: "superseded" };

      await registerTask(options.taskManager
        ? { platform: options.platform, taskManager: options.taskManager }
        : { platform: options.platform });
      if (requestedGen !== generation) return { status: "superseded" };

      const boundMission: ActiveCaptainMission = Object.freeze({
        actorId: options.actorId,
        assignmentId: options.assignmentId,
      });

      const alreadyRunning = await api.hasStartedLocationUpdatesAsync(CAPTAIN_MISSION_LOCATION_TASK);
      if (requestedGen !== generation) return { status: "superseded" };

      activeMission = boundMission;
      activeSink = options.onSample ?? null;

      if (alreadyRunning) {
        const outcome: StartTrackingOutcome = { status: "already-running", assignmentId: options.assignmentId };
        emit({
          mission: boundMission,
          outcome,
          lastSample: sameMission ? snapshot.lastSample : null,
          lastSinkError: sameMission ? snapshot.lastSinkError : null,
        });
        return outcome;
      }

      await api.startLocationUpdatesAsync(CAPTAIN_MISSION_LOCATION_TASK, {
        accuracy: 3, // Location.Accuracy.Balanced
        timeInterval: 15_000,
        distanceInterval: 25,
        showsBackgroundLocationIndicator: true,
        pausesUpdatesAutomatically: false,
        foregroundService: {
          notificationTitle: "تتبع مهمة التوصيل",
          notificationBody: "يُستخدم موقعك فقط أثناء تنفيذ مهمة التوصيل النشطة.",
        },
      });

      // Re-check after OS start in case stop() or mission switch arrived mid-flight.
      if (requestedGen !== generation) {
        await stopOsUpdatesIfRunning(api).catch(() => {});
        return { status: "superseded" };
      }

      const outcome: StartTrackingOutcome = { status: "started", assignmentId: options.assignmentId };
      emit({ mission: boundMission, outcome, lastSample: null, lastSinkError: null });
      return outcome;
    });
  }

  function stop(options: Readonly<{
    platform: string;
    location?: CaptainBackgroundLocationAdapter;
  }>): Promise<boolean> {
    const requestedGen = ++generation;
    activeMission = null;
    activeSink = null;
    emit({ mission: null, outcome: null, lastSample: null, lastSinkError: null });

    return enqueue(async () => {
      if (!isSupportedNativePlatform(options.platform)) return false;
      const api = await resolveLocation(options.location);
      // Even if a newer start() arrived after this stop(), only stop OS updates
      // if this stop is still the latest transition.
      if (requestedGen !== generation) return false;
      return stopOsUpdatesIfRunning(api);
    });
  }

  return Object.freeze({
    registerTask,
    start,
    stop,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot() {
      return snapshot;
    },
    getServerSnapshot() {
      return snapshot;
    },
  });
}

export const captainMissionLocation = createCaptainMissionLocationController();

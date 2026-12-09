import { isIdentityActorId } from "@bthwani/identity";

export const CAPTAIN_MISSION_LOCATION_TASK = "bthwani.captain.mission-location.v1";

const assignmentIdPattern = /^[A-Za-z0-9._-]{8,128}$/;

export type CaptainLocationSample = Readonly<{
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  timestampMs: number;
}>;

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
  | Readonly<{ status: "unsupported" }>
  | Readonly<{ status: "invalid-mission" }>
  | Readonly<{ status: "permission-required"; scope: "foreground" | "background" }>
  | Readonly<{ status: "services-disabled" }>;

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

export async function startCaptainMissionLocationTracking(options: Readonly<{
  platform: string;
  actorId: string;
  assignmentId: string;
  location?: CaptainBackgroundLocationAdapter;
}>): Promise<StartTrackingOutcome> {
  if (options.platform !== "android" && options.platform !== "ios") {
    return { status: "unsupported" };
  }
  if (!isIdentityActorId(options.actorId) || !assignmentIdPattern.test(options.assignmentId)) {
    return { status: "invalid-mission" };
  }
  const api: CaptainBackgroundLocationAdapter = options.location ?? (await import("expo-location"));
  const fg = await api.getForegroundPermissionsAsync();
  if (!fg.granted) return { status: "permission-required", scope: "foreground" };
  const bg = await api.getBackgroundPermissionsAsync();
  if (!bg.granted) return { status: "permission-required", scope: "background" };
  if (!await api.hasServicesEnabledAsync()) return { status: "services-disabled" };

  if (await api.hasStartedLocationUpdatesAsync(CAPTAIN_MISSION_LOCATION_TASK)) {
    return { status: "already-running", assignmentId: options.assignmentId };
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
  return { status: "started", assignmentId: options.assignmentId };
}

export async function stopCaptainMissionLocationTracking(options: Readonly<{
  platform: string;
  location?: CaptainBackgroundLocationAdapter;
}>): Promise<boolean> {
  if (options.platform !== "android" && options.platform !== "ios") return false;
  const api: CaptainBackgroundLocationAdapter = options.location ?? (await import("expo-location"));
  if (!await api.hasStartedLocationUpdatesAsync(CAPTAIN_MISSION_LOCATION_TASK)) return false;
  await api.stopLocationUpdatesAsync(CAPTAIN_MISSION_LOCATION_TASK);
  return true;
}

export async function registerCaptainMissionLocationTask(
  onSample: (sample: CaptainLocationSample) => void | Promise<void>,
  taskManager?: CaptainTaskManagerAdapter,
): Promise<boolean> {
  const tm: CaptainTaskManagerAdapter = taskManager ?? (await import("expo-task-manager"));
  if (tm.isTaskDefined(CAPTAIN_MISSION_LOCATION_TASK)) return false;
  tm.defineTask(CAPTAIN_MISSION_LOCATION_TASK, async ({ data, error }) => {
    if (error || !data || typeof data !== "object") return;
    const locations = (data as { locations?: unknown }).locations;
    if (!Array.isArray(locations) || locations.length === 0) return;
    const latest = parseCaptainLocationSample(locations[locations.length - 1]);
    if (latest) await onSample(latest);
  });
  return true;
}

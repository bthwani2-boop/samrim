import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isDateTime, ownerDateTimeParts, ownerTimestampFitsStorage } from "./owner-datetime.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId, isPublicId, trimOwnerWhitespace } from "./wire-values.ts";


/** DSH owns Store availability; the same wire contract serves native and browser projections. */
export type StoreWeeklyWindow = Readonly<{
  weekday: number;
  opens: number;
  closes: number;
}>;
export type StoreOperationalAvailability = Readonly<{
  storeId: string;
  timezone: string;
  weekly: readonly StoreWeeklyWindow[] | null;
  pausedUntil?: string;
  preparationMinutes: number;
  version: number;
  actingActorId: string;
  reason: string;
}>;
export type StoreOperationalChange = Readonly<{
  operationId: string;
  expectedVersion: number;
  weekly: readonly StoreWeeklyWindow[];
  pausedUntil?: string | null;
  preparationMinutes: number;
  reason: string;
}>;
export type StoreOperationalResult = Readonly<{
  availability: StoreOperationalAvailability;
  replay: boolean;
}>;

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
const dayMinutes = 24 * 60;
const weekMinutes = 7 * dayMinutes;

/** Local schedule notation is not an instant: 24:00 represents closing midnight. */
export function formatStoreScheduleMinute(minutes: number): string {
  if (!integer(minutes, 0, dayMinutes)) throw new RangeError("INVALID_STORE_SCHEDULE_MINUTE");
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function parseStoreScheduleMinute(value: string, closing: boolean): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match || match[0] !== value) return null;
  const hours = Number(match[1]), minutes = Number(match[2]);
  if (minutes >= 60) return null;
  const total = hours * 60 + minutes;
  return integer(total, 0, closing ? dayMinutes : dayMinutes - 1) ? total : null;
}

/** Presentation-only pause state. Preserve the owner instant's sub-millisecond
 * precision; an integer millisecond clock reaches expiry at the ceiling.
 * The owner still independently validates current orderability and changes.
 */
export function storePauseActive(pausedUntil: string | undefined, now: number): boolean | null {
  if (!Number.isSafeInteger(now) || Math.abs(now) > 8.64e15) return null;
  if (pausedUntil === undefined) return false;
  if (!isDateTime(pausedUntil) || !ownerTimestampFitsStorage(pausedUntil)) return null;
  const { wholeSecond, fraction } = ownerDateTimeParts(pausedUntil);
  const millis = Date.parse(wholeSecond) + Number(fraction.padEnd(3, "0").slice(0, 3));
  const expiry = millis + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0);
  return Number.isFinite(expiry) ? now < expiry : null;
}

/** Bind a new proposal to the action actually presented. An expired or
 * invalid observation never silently reverses pause/resume. Replays retain
 * their original command separately; this function only prepares new intent.
 */
export function deriveStorePauseChange(pausedUntil: string | undefined, shownPaused: boolean | null,
  duration: string, now: number, mode: "toggle" | "preserve" = "toggle"): { pausedUntil: string | null } | null {
  const active = storePauseActive(pausedUntil, now);
  if (active === null || active !== shownPaused) return null;
  if (mode === "preserve") return { pausedUntil: active ? pausedUntil ?? null : null };
  if (active) return { pausedUntil: null };
  const normalized = duration.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, digit => String(digit.charCodeAt(0) & 15));
  const match = /^\d{1,6}$/.exec(normalized);
  if (!match || match[0] !== normalized || Number(normalized) <= 0) return null;
  const instant = new Date(now + Number(normalized) * 60_000);
  if (!Number.isFinite(instant.getTime())) return null;
  const value = instant.toISOString();
  return isDateTime(value) ? { pausedUntil: value } : null;
}

/** Mirror DSH ValidateSchedule at the wire boundary, not as orderability
 * authority. The week is cyclic and intervals are half-open: adjacent
 * endpoints are valid, overnight wraps, and equal endpoints are ambiguous.
 * The same immutable snapshot admits requests, reads and historical receipts.
 */
function weeklySnapshot(value: unknown): readonly StoreWeeklyWindow[] | null {
  const rows = captureJsonArray(value, weekMinutes);
  if (!rows) return null;
  const occupied = new Uint8Array(weekMinutes);
  const weekly: StoreWeeklyWindow[] = [];
  for (const row of rows) {
    const item = captureJsonRecord(row);
    if (!item || !exactJsonKeys(item, ["weekday", "opens", "closes"]) ||
        !integer(item.weekday, 0, 6) || !integer(item.opens, 0, dayMinutes - 1) ||
        !integer(item.closes, 0, dayMinutes) || item.opens === item.closes) return null;
    const start = item.weekday * dayMinutes + item.opens;
    const end = item.weekday * dayMinutes + item.closes + (item.closes < item.opens ? dayMinutes : 0);
    for (let minute = start; minute < end; minute++) {
      const index = minute % weekMinutes;
      if (occupied[index]) return null;
      occupied[index] = 1;
    }
    weekly.push(Object.freeze({ weekday: item.weekday, opens: item.opens, closes: item.closes }));
  }
  return Object.freeze(weekly);
}
function commandSnapshot(value: unknown): StoreOperationalChange | null {
  const item = captureJsonRecord(value, ["operationId", "expectedVersion", "weekly", "preparationMinutes", "reason"], ["pausedUntil"]);
  if (!item || !isDshOperationId(item.operationId) ||
    !integer(item.expectedVersion, 1, Number.MAX_SAFE_INTEGER - 1) || !integer(item.preparationMinutes, 0, 1440) ||
    typeof item.reason !== "string" || trimOwnerWhitespace(item.reason).length === 0 ||
    /\p{Cs}/u.test(item.reason) || Array.from(item.reason).length > 300 ||
    (item.pausedUntil !== undefined && item.pausedUntil !== null && !isDateTime(item.pausedUntil))) return null;
  const weekly = weeklySnapshot(item.weekly);
  if (!weekly) return null;
  return Object.freeze({
    operationId: item.operationId, expectedVersion: item.expectedVersion, weekly,
    preparationMinutes: item.preparationMinutes, reason: item.reason,
    ...(item.pausedUntil !== undefined ? { pausedUntil: item.pausedUntil } : {}),
  });
}
function availabilitySnapshot(value: unknown, storeId: string): StoreOperationalAvailability | null {
  const item = captureJsonRecord(value, ["storeId", "timezone", "weekly", "preparationMinutes", "version", "actingActorId", "reason"], ["pausedUntil"]);
  if (!item || !isPublicId(storeId) || item.storeId !== storeId || typeof item.timezone !== "string" ||
    item.timezone.length < 3 || item.timezone.length > 64 || item.timezone === "Local" ||
    (item.pausedUntil !== undefined && !isDateTime(item.pausedUntil)) ||
    !integer(item.preparationMinutes, 0, 1440) || !integer(item.version, 1) ||
    typeof item.actingActorId !== "string" ||
    (item.weekly === null ? item.actingActorId !== "" : !isIdentityActorId(item.actingActorId)) ||
    typeof item.reason !== "string" || Array.from(item.reason).length > 300) return null;
  const weekly = item.weekly === null ? null : weeklySnapshot(item.weekly);
  if (weekly === null && item.weekly !== null) return null;
  return Object.freeze({
    storeId, timezone: item.timezone, weekly, preparationMinutes: item.preparationMinutes,
    version: item.version, actingActorId: item.actingActorId, reason: item.reason,
    ...(item.pausedUntil !== undefined ? { pausedUntil: item.pausedUntil } : {}),
  });
}
export function validStoreOperationalChange(value: unknown): value is StoreOperationalChange {
  return commandSnapshot(value) !== null;
}
/** Prepare once before asynchronous authentication, locking, or dispatch. */
export function prepareStoreOperationalChange(value: unknown): StoreOperationalChange {
  const command = commandSnapshot(value);
  if (!command) throw new DshPublicError(400, "INVALID_OPERATIONAL_CHANGE");
  return command;
}
export function parseStoreOperationalAvailability(value: unknown, storeId: string): StoreOperationalAvailability {
  const availability = availabilitySnapshot(value, storeId);
  if (!availability || !ownerTimestampFitsStorage(availability.pausedUntil)) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return availability;
}

function sameWeekly(actual: readonly StoreWeeklyWindow[], expected: readonly StoreWeeklyWindow[]): boolean {
  if (actual.length !== expected.length) return false;
  const order = (a: StoreWeeklyWindow, b: StoreWeeklyWindow) =>
    a.weekday - b.weekday || a.opens - b.opens || a.closes - b.closes;
  const sorted = [...expected].sort(order);
  return [...actual].sort(order).every((window, index) => {
    const wanted = sorted[index];
    return wanted !== undefined && order(window, wanted) === 0;
  });
}
/** Compare Go's original historical instant even when the offset differs. */
function samePause(actual: string | undefined, expected: string | null | undefined): boolean {
  if (!actual || !expected) return actual === undefined && expected == null;
  const a = ownerDateTimeParts(actual), b = ownerDateTimeParts(expected);
  return Date.parse(a.wholeSecond) === Date.parse(b.wholeSecond) &&
    a.fraction.slice(0, 9).padEnd(9, "0") === b.fraction.slice(0, 9).padEnd(9, "0");
}
export function confirmStoreOperationalResult(
  value: unknown, storeId: string, change: StoreOperationalChange, actorId?: string,
): StoreOperationalResult {
  const command = commandSnapshot(change);
  const result = captureJsonRecord(value, ["availability", "replay"]);
  const availability = result && availabilitySnapshot(result.availability, storeId);
  const weekly = availability?.weekly;
  if (!command || !result || typeof result.replay !== "boolean" || !availability || !weekly ||
    availability.version !== command.expectedVersion + 1 ||
    availability.preparationMinutes !== command.preparationMinutes ||
    availability.reason !== trimOwnerWhitespace(command.reason) ||
    (actorId !== undefined && (!isIdentityActorId(actorId) || availability.actingActorId !== actorId)) ||
    (!result.replay && (!ownerTimestampFitsStorage(command.pausedUntil) || !ownerTimestampFitsStorage(availability.pausedUntil))) ||
    !samePause(availability.pausedUntil, command.pausedUntil) ||
    !sameWeekly(weekly, command.weekly)) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return Object.freeze({ availability, replay: result.replay });
}

function assertStoreId(storeId: string) {
  if (!isPublicId(storeId)) throw new DshPublicError(0, "STORE_ID_INVALID");
}

export async function getStoreOperationalAvailability(
  baseUrl: string, storeId: string, bearer: string, signal?: AbortSignal,
): Promise<StoreOperationalAvailability> {
  assertStoreId(storeId);
  const body = await privateOwnerRequest(baseUrl, dshOperations.getStoreOperationalAvailability.path.replace("{storeID}", encodeURIComponent(storeId)), bearer, "GET", undefined, signal);
  const availability = parseStoreOperationalAvailability(body, storeId);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return availability;
}

export async function updateStoreOperationalAvailability(
  baseUrl: string, storeId: string, bearer: string, change: StoreOperationalChange, signal?: AbortSignal, actorId?: string,
): Promise<StoreOperationalResult> {
  const command = prepareStoreOperationalChange(change);
  assertStoreId(storeId);
  if (actorId !== undefined && !isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_OPERATIONAL_CHANGE");
  const body = await privateOwnerRequest(baseUrl, dshOperations.updateStoreOperationalAvailability.path.replace("{storeID}", encodeURIComponent(storeId)), bearer, "PATCH", command, signal);
  const result = confirmStoreOperationalResult(body, storeId, command, actorId);
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  return result;
}

export function createBrowserStoreAvailability(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, origin, session, ["merchant", "operator"]);
  return {
    read(storeId: string, signal: AbortSignal) {
      assertStoreId(storeId);
      const id = "getStoreOperationalAvailability";
      return execute(signal, id, dshOperations[id].path.replace("{storeID}", encodeURIComponent(storeId)), undefined,
        value => parseStoreOperationalAvailability(value, storeId));
    },
    save(storeId: string, change: StoreOperationalChange, signal: AbortSignal) {
      assertStoreId(storeId);
      const command = prepareStoreOperationalChange(change);
      const id = "updateStoreOperationalAvailability";
      return execute(signal, id, dshOperations[id].path.replace("{storeID}", encodeURIComponent(storeId)), command,
        value => confirmStoreOperationalResult(value, storeId, command, admitted.actorId));
    },
  };
}

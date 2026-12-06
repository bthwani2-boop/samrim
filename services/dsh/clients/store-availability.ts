import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { DshPublicError, isDateTime, isPublicId, ownerDateTimeParts, ownerTimestampFitsStorage, trimOwnerWhitespace } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";


/** DSH owns Store availability; the same wire contract serves native and browser projections. */
export interface StoreWeeklyWindow {
  weekday: number;
  opens: number;
  closes: number;
}
export interface StoreOperationalAvailability {
  storeId: string;
  timezone: string;
  weekly: StoreWeeklyWindow[] | null;
  pausedUntil?: string;
  preparationMinutes: number;
  version: number;
  actingActorId: string;
  reason: string;
}
export interface StoreOperationalChange {
  operationId: string;
  expectedVersion: number;
  weekly: StoreWeeklyWindow[];
  pausedUntil?: string | null;
  preparationMinutes: number;
  reason: string;
}
export interface StoreOperationalResult {
  availability: StoreOperationalAvailability;
  replay: boolean;
}

/** Domain keys are admitted on the canonical plain JSON snapshot. */
function record(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined {
  const item = ownerRecord(value);
  if (!item || !required.every(key => Object.hasOwn(item, key)) ||
      !Object.keys(item).every(key => required.includes(key) || optional.includes(key))) return undefined;
  return item;
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
const dayMinutes = 24 * 60;
const weekMinutes = 7 * dayMinutes;

/** Mirror DSH ValidateSchedule at the wire boundary, not as orderability
 * authority. The week is cyclic and intervals are half-open: adjacent
 * endpoints are valid, overnight wraps, and equal endpoints are ambiguous.
 * The same immutable snapshot admits requests, reads and historical receipts.
 */
function weeklySnapshot(value: unknown): StoreWeeklyWindow[] | null {
  const rows = ownerList(value, weekMinutes);
  if (!rows) return null;
  const occupied = new Uint8Array(weekMinutes);
  const weekly: StoreWeeklyWindow[] = [];
  for (const row of rows) {
    const item = ownerRecord(row);
    if (!item || !exactOwnerKeys(item, ["weekday", "opens", "closes"]) ||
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
  Object.freeze(weekly);
  return weekly;
}
function commandSnapshot(value: unknown): StoreOperationalChange | null {
  const item = record(value, ["operationId", "expectedVersion", "weekly", "preparationMinutes", "reason"], ["pausedUntil"]);
  if (!item || typeof item.operationId !== "string" || !/^[A-Za-z0-9._-]{8,128}$/.test(item.operationId) ||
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
  const item = record(value, ["storeId", "timezone", "weekly", "preparationMinutes", "version", "actingActorId", "reason"], ["pausedUntil"]);
  if (!item || !isPublicId(storeId) || item.storeId !== storeId || typeof item.timezone !== "string" ||
    item.timezone.length < 3 || item.timezone.length > 64 || item.timezone === "Local" ||
    (item.pausedUntil !== undefined && !isDateTime(item.pausedUntil)) ||
    !integer(item.preparationMinutes, 0, 1440) || !integer(item.version, 1) ||
    typeof item.actingActorId !== "string" ||
    (item.weekly === null ? item.actingActorId !== "" : !isIdentityActorId(item.actingActorId)) ||
    typeof item.reason !== "string" || Array.from(item.reason).length > 300) return null;
  const weekly = item.weekly === null ? null : weeklySnapshot(item.weekly);
  if (weekly === null && item.weekly !== null) return null;
  return {
    storeId, timezone: item.timezone, weekly, preparationMinutes: item.preparationMinutes,
    version: item.version, actingActorId: item.actingActorId, reason: item.reason,
    ...(item.pausedUntil !== undefined ? { pausedUntil: item.pausedUntil } : {}),
  };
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

function sameWeekly(actual: StoreWeeklyWindow[], expected: StoreWeeklyWindow[]): boolean {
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
  const result = record(value, ["availability", "replay"]);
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
  return { availability, replay: result.replay };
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
  if (session.role !== "merchant" && session.role !== "operator") throw new DshPublicError(401, "UNAUTHENTICATED");
  const execute = createBrowserDshAccess(identityOrigin, origin, session, session.role);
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
        value => confirmStoreOperationalResult(value, storeId, command, session.actorId));
    },
  };
}

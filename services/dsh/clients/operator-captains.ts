import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { captainStandingVersionValid } from "./captain-standing.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOpaqueCursor, isDshOperationId } from "./wire-values.ts";

/** DSH owns the exact private Operator Captain review projection. */
export const captainStandingStatuses = ["PENDING", "APPROVED", "SUSPENDED", "REVOKED"] as const;
export type CaptainStandingStatus = typeof captainStandingStatuses[number];
export interface OperatorCaptainStanding {
  actorId: string;
  status: CaptainStandingStatus;
  version: number;
}
export interface OperatorCaptainStandingPage {
  items: OperatorCaptainStanding[];
  nextCursor?: string;
}
export interface OperatorCaptainStandingChange {
  status: "APPROVED" | "SUSPENDED" | "REVOKED";
  expectedVersion: number;
  operationId: string;
  reason: string;
}

export function isCaptainStandingActorId(value: unknown): value is string {
  return isIdentityActorId(value) && value !== "." && value !== ".." && !/[/\\]/.test(value);
}
// The cursor is opaque to application callers. Its owner SDK verifies the
// canonical DSH encoding and scope, matching Go RawURLEncoding.Strict.
function captainCursorActor(value: unknown, status: CaptainStandingStatus): string | undefined {
  if (!isDshOpaqueCursor(value)) return undefined;
  try {
    const raw = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
    const canonical = btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    if (canonical !== value) return undefined;
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(raw, char => char.charCodeAt(0)));
    const separator = decoded.indexOf("\n");
    if (separator < 0 || decoded.slice(0, separator) !== status) return undefined;
    const actor = decoded.slice(separator + 1);
    return isCaptainStandingActorId(actor) ? actor : undefined;
  } catch {
    return undefined;
  }
}
export function isOperatorCaptainCursor(value: unknown, status: CaptainStandingStatus): value is string {
  return captainStandingStatuses.includes(status) && captainCursorActor(value, status) !== undefined;
}
export function operatorCaptainStandingFrom(value: unknown): OperatorCaptainStanding | undefined {
  const v = captureJsonRecord(value);
  if (!v || !exactJsonKeys(v, ["actorId", "status", "version"]) ||
      !isCaptainStandingActorId(v.actorId) || !captainStandingStatuses.includes(v.status as CaptainStandingStatus) ||
      !captainStandingVersionValid(v.status as CaptainStandingStatus, v.version)) return undefined;
  return { actorId: v.actorId, status: v.status as CaptainStandingStatus, version: v.version };
}
// PostgreSQL C collation and Go string comparison both order UTF-8 bytes.
function actorIdPrecedes(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (const [i, byte] of a.entries()) {
    const other = b[i];
    if (other === undefined) return false;
    if (byte !== other) return byte < other;
  }
  return a.length < b.length;
}

export function operatorCaptainStandingPageFrom(
  value: unknown, status: CaptainStandingStatus, limit: number, cursor?: string,
): OperatorCaptainStandingPage | undefined {
  const page = captureJsonRecord(value);
  if (!page || !captainStandingStatuses.includes(status) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50) return undefined;
  const hasCursor = Object.hasOwn(page, "nextCursor");
  if (!exactJsonKeys(page, hasCursor ? ["items", "nextCursor"] : ["items"])) return undefined;
  const source = captureJsonArray(page.items, limit);
  if (!source) return undefined;
  let previous = cursor === undefined ? undefined : captainCursorActor(cursor, status);
  if (cursor !== undefined && previous === undefined) return undefined;
  const items: OperatorCaptainStanding[] = [];
  for (const value of source) {
    const item = operatorCaptainStandingFrom(value);
    if (!item || item.status !== status ||
        (previous !== undefined && !actorIdPrecedes(previous, item.actorId))) return undefined;
    items.push(item);
    previous = item.actorId;
  }
  if (!hasCursor) return { items };
  const nextCursor = page.nextCursor;
  if (typeof nextCursor !== "string" || items.length !== limit || previous === undefined ||
      captainCursorActor(nextCursor, status) !== previous || nextCursor === cursor) return undefined;
  return { items, nextCursor };
}
/** A review decision must leave an exactly representable successor. */
export function captainStandingChangeVersionValid(status: unknown, expectedVersion: unknown): expectedVersion is number {
  return (status === "APPROVED" || status === "SUSPENDED" || status === "REVOKED") &&
    typeof expectedVersion === "number" && Number.isSafeInteger(expectedVersion) && expectedVersion >= 1 &&
    captainStandingVersionValid(status, expectedVersion + 1);
}

export function operatorCaptainStandingChangeFrom(value: unknown): OperatorCaptainStandingChange | undefined {
  const v = captureJsonRecord(value);
  if (!v || !exactJsonKeys(v, ["status", "expectedVersion", "operationId", "reason"]) ||
      (v.status !== "APPROVED" && v.status !== "SUSPENDED" && v.status !== "REVOKED") ||
      !captainStandingChangeVersionValid(v.status, v.expectedVersion) ||
      !isDshOperationId(v.operationId) ||
      typeof v.reason !== "string" || v.reason.trim() !== v.reason ||
      Array.from(v.reason).length < 1 || Array.from(v.reason).length > 300) return undefined;
  return { status: v.status, expectedVersion: v.expectedVersion, operationId: v.operationId, reason: v.reason };
}


type ReviewOptions = { status?: CaptainStandingStatus; cursor?: string; limit?: number; signal?: AbortSignal };
function preparePage(options: ReviewOptions) {
  const { status: requestedStatus, limit: requestedLimit, cursor } = options;
  const status = requestedStatus ?? "PENDING";
  const limit = requestedLimit ?? 20;
  if (!captainStandingStatuses.includes(status) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
    (cursor !== undefined && !isOperatorCaptainCursor(cursor, status))) throw new DshPublicError(400, "INVALID_REQUEST");
  const params = new URLSearchParams({ status });
  if (requestedLimit !== undefined) params.set("limit", String(limit));
  if (cursor !== undefined) params.set("cursor", cursor);
  return { path: `${dshOperations.listOperatorCaptainStandings.path}?${params}`, parse(body: unknown) {
    const page = operatorCaptainStandingPageFrom(body, status, limit, cursor);
    if (!page) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    return page;
  } };
}
function detailPath(actorId: string) {
  if (!isCaptainStandingActorId(actorId)) throw new DshPublicError(400, "INVALID_REQUEST");
  return dshOperations.getOperatorCaptainStanding.path.replace("{actorId}", encodeURIComponent(actorId));
}
function parseDetail(body: unknown, actorId: string) {
  const result = operatorCaptainStandingFrom(body);
  if (!result || result.actorId !== actorId) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return result;
}
function prepareChange(actorId: string, change: OperatorCaptainStandingChange) {
  const submitted = operatorCaptainStandingChangeFrom(change);
  if (!isCaptainStandingActorId(actorId) || !submitted) throw new DshPublicError(400, "INVALID_REQUEST");
  return { submitted, path: dshOperations.changeCaptainStandingByAuthorizedOperator.path.replace("{actorId}", encodeURIComponent(actorId)),
    parse(body: unknown) {
      const result = operatorCaptainStandingFrom(body);
      if (!result || result.actorId !== actorId || result.status !== submitted.status ||
        result.version !== submitted.expectedVersion + 1) throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
      return result;
    } };
}
function requireCurrentRead(signal?: AbortSignal) {
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
}

export async function listOperatorCaptainStandings(baseUrl: string, bearer: string, options: ReviewOptions = {}): Promise<OperatorCaptainStandingPage> {
  const request = preparePage(options);
  requireCurrentRead(options.signal);
  const result = request.parse(await privateOwnerRequest(baseUrl, request.path, bearer, "GET", undefined, options.signal));
  requireCurrentRead(options.signal);
  return result;
}
export async function changeOperatorCaptainStanding(baseUrl: string, actorId: string, bearer: string,
  change: OperatorCaptainStandingChange, signal?: AbortSignal): Promise<OperatorCaptainStanding> {
  const request = prepareChange(actorId, change);
  const result = request.parse(await privateOwnerRequest(baseUrl, request.path, bearer, "PATCH", request.submitted, signal));
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  return result;
}
export async function getOperatorCaptainStanding(baseUrl: string, actorId: string, bearer: string, signal?: AbortSignal): Promise<OperatorCaptainStanding> {
  const path = detailPath(actorId);
  requireCurrentRead(signal);
  const result = parseDetail(await privateOwnerRequest(baseUrl, path, bearer, "GET", undefined, signal), actorId);
  requireCurrentRead(signal);
  return result;
}

/** Both transports share the exact DSH review command and receipt admission. */
export function createBrowserCaptainReview(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { execute } = createBrowserDshAccess(identityOrigin, origin, session, ["operator"]);
  return {
    list(signal: AbortSignal, options: Omit<ReviewOptions, "signal"> = {}) {
      const request = preparePage(options);
      return execute(signal, "listOperatorCaptainStandings", request.path, undefined, request.parse);
    },
    detail(signal: AbortSignal, actorId: string) {
      return execute(signal, "getOperatorCaptainStanding", detailPath(actorId), undefined, body => parseDetail(body, actorId));
    },
    change(signal: AbortSignal, actorId: string, change: OperatorCaptainStandingChange) {
      const request = prepareChange(actorId, change);
      return execute(signal, "changeCaptainStandingByAuthorizedOperator", request.path, request.submitted, request.parse);
    },
  };
}

import { DshPublicError, onlyKeys, validOwnerActorId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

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
  return validOwnerActorId(value) && value !== "." && value !== ".." && !/[/\\]/.test(value);
}
// The cursor is opaque to application callers. Its owner SDK verifies the
// canonical DSH encoding and scope, matching Go RawURLEncoding.Strict.
function captainCursorActor(value: unknown, status: CaptainStandingStatus): string | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(value)) return undefined;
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
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function isOperatorCaptainStanding(value: unknown): value is OperatorCaptainStanding {
  const v = record(value);
  return v !== null && Object.keys(v).length === 3 && onlyKeys(v, ["actorId", "status", "version"]) &&
    isCaptainStandingActorId(v.actorId) && captainStandingStatuses.includes(v.status as CaptainStandingStatus) &&
    Number.isSafeInteger(v.version) && Number(v.version) >= 1;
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

export function isOperatorCaptainStandingPage(
  value: unknown, status: CaptainStandingStatus, limit: number, cursor?: string,
): value is OperatorCaptainStandingPage {
  const page = record(value);
  if (page === null || !captainStandingStatuses.includes(status) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !onlyKeys(page, ["items", "nextCursor"]) || !Array.isArray(page.items) ||
      page.items.length > limit) return false;
  let previous = cursor === undefined ? undefined : captainCursorActor(cursor, status);
  if (cursor !== undefined && previous === undefined) return false;
  for (const item of page.items) {
    if (!isOperatorCaptainStanding(item) || item.status !== status ||
        (previous !== undefined && !actorIdPrecedes(previous, item.actorId))) return false;
    previous = item.actorId;
  }
  return page.nextCursor === undefined ||
    (page.items.length === limit && previous !== undefined &&
      captainCursorActor(page.nextCursor, status) === previous && page.nextCursor !== cursor);
}
export function validOperatorCaptainStandingChange(value: unknown): value is OperatorCaptainStandingChange {
  const v = record(value);
  return v !== null && Object.keys(v).length === 4 && onlyKeys(v, ["status", "expectedVersion", "operationId", "reason"]) &&
    ["APPROVED", "SUSPENDED", "REVOKED"].includes(v.status as string) &&
    Number.isSafeInteger(v.expectedVersion) && Number(v.expectedVersion) >= 1 &&
    typeof v.operationId === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(v.operationId) &&
    typeof v.reason === "string" && v.reason.trim() === v.reason &&
    Array.from(v.reason).length >= 1 && Array.from(v.reason).length <= 300;
}

export async function listOperatorCaptainStandings(
  baseUrl: string, bearer: string,
  options: { status?: CaptainStandingStatus; cursor?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<OperatorCaptainStandingPage> {
  const status = options.status ?? "PENDING";
  const limit = options.limit ?? 20;
  if (!captainStandingStatuses.includes(status) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
    (options.cursor !== undefined && !isOperatorCaptainCursor(options.cursor, status))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  if (options.signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  const params = new URLSearchParams({ status });
  if (options.limit !== undefined) params.set("limit", String(limit));
  if (options.cursor !== undefined) params.set("cursor", options.cursor);
  const body = await privateOwnerRequest(baseUrl, `${dshOperations.listOperatorCaptainStandings.path}?${params}`, bearer, "GET", undefined, options.signal);
  if (!isOperatorCaptainStandingPage(body, status, limit, options.cursor)) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  if (options.signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return body;
}
export async function changeOperatorCaptainStanding(
  baseUrl: string, actorId: string, bearer: string,
  change: OperatorCaptainStandingChange, signal?: AbortSignal,
): Promise<OperatorCaptainStanding> {
  if (!isCaptainStandingActorId(actorId) || !validOperatorCaptainStandingChange(change)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const submitted = { ...change };
  const result = await privateOwnerRequest(baseUrl,
    dshOperations.changeCaptainStandingByAuthorizedOperator.path.replace("{actorId}", encodeURIComponent(actorId)), bearer, "PATCH", submitted, signal);
  if (!isOperatorCaptainStanding(result) || result.actorId !== actorId ||
    result.status !== submitted.status || result.version !== submitted.expectedVersion + 1) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  return result;
}
export async function getOperatorCaptainStanding(
  baseUrl: string, actorId: string, bearer: string, signal?: AbortSignal,
): Promise<OperatorCaptainStanding> {
  if (!isCaptainStandingActorId(actorId)) throw new DshPublicError(400, "INVALID_REQUEST");
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  const body = await privateOwnerRequest(baseUrl,
    dshOperations.getOperatorCaptainStanding.path.replace("{actorId}", encodeURIComponent(actorId)), bearer, "GET", undefined, signal);
  if (!isOperatorCaptainStanding(body) || body.actorId !== actorId) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return body;
}

/** DSH current standing is separate from the Identity Captain role. */
import { consumeOwnerResponse, DshPublicError, endpoint, fetchOwnerHeaders, readBoundedOwnerJSON } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";

export interface CaptainStanding {
  actorId: string;
  status: "APPROVED";
  version: number;
}

export type CaptainApplicationStatus = "PENDING" | "APPROVED";
type CurrentStanding = Omit<CaptainStanding, "status"> & { status: CaptainApplicationStatus };
type CurrentOperation =
  | typeof dshOperations.getCurrentCaptainStanding
  | typeof dshOperations.getCurrentCustomerCaptainEligibility
  | typeof dshOperations.getCurrentCustomerCaptainApplication
  | typeof dshOperations.applyCurrentCustomerForCaptainStanding;

export class CaptainStandingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.name = "CaptainStandingError";
  }
}

function hasActorContext(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function standingFrom(value: unknown, actorId: string, invalidCode: string): CurrentStanding {
  const invalid = () => new CaptainStandingError(502, invalidCode);
  if (!hasActorContext(actorId) || !value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 3 ||
    !["actorId", "status", "version"].every(key => Object.hasOwn(record, key))) throw invalid();
  const { actorId: actualActor, status, version } = record;
  if (actualActor !== actorId || (status !== "PENDING" && status !== "APPROVED") ||
    typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw invalid();
  return { actorId, status, version };
}

export function captainStandingFrom(value: unknown, actorId: string): CaptainStanding {
  const standing = standingFrom(value, actorId, "OWNER_RESPONSE_INVALID");
  if (standing.status !== "APPROVED") throw new CaptainStandingError(502, "OWNER_RESPONSE_INVALID");
  return { ...standing, status: "APPROVED" };
}

async function currentStanding(
  origin: string, bearer: string, operation: CurrentOperation, actorId: string, signal?: AbortSignal,
): Promise<unknown> {
  // Actor context binds the reply, not authority. Only the owner authorizes the bearer.
  if (!hasActorContext(actorId)) throw new CaptainStandingError(400, "INVALID_REQUEST");
  if (typeof bearer !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(bearer)) {
    throw new CaptainStandingError(401, "UNAUTHORIZED");
  }

  let url: URL;
  try {
    url = endpoint(origin, operation.path);
  } catch (error) {
    if (!(error instanceof DshPublicError)) throw error;
    throw new CaptainStandingError(0, error.code === "DSH_ENDPOINT_NOT_CONFIGURED" ? "DSH_ENDPOINT_INVALID" : error.code);
  }

  const mutation = operation.method === "POST";
  const cancelledCode = mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE";
  const invalidCode = mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID";
  let response: Response;
  try {
    response = await fetchOwnerHeaders(url, {
      method: operation.method, redirect: "error", cache: "no-store", credentials: "omit",
      headers: { Authorization: "Bearer " + bearer, Accept: "application/json" }, signal: signal ?? null,
    });
  } catch {
    throw new CaptainStandingError(0, mutation ? "OPERATION_RESULT_UNKNOWN" :
      signal?.aborted ? "OWNER_RESPONSE_STALE" : "OWNER_NETWORK_UNAVAILABLE");
  }

  return consumeOwnerResponse(response, async () => {
    if (signal?.aborted) throw new CaptainStandingError(0, cancelledCode);
    if (!response.ok) {
      const code = response.status === 403 ? "CAPTAIN_NOT_ELIGIBLE" :
        response.status === 401 ? "UNAUTHORIZED" : response.status >= 500 ?
          (mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_UNAVAILABLE") : "OWNER_REQUEST_FAILED";
      throw new CaptainStandingError(response.status, code);
    }
    if (response.status !== 200) throw new CaptainStandingError(502, invalidCode);
    let body: unknown;
    try {
      body = await readBoundedOwnerJSON(response, 4096, 4096, signal, "private-json");
    } catch {
      if (signal?.aborted) throw new CaptainStandingError(0, cancelledCode);
      throw new CaptainStandingError(502, invalidCode);
    }
    if (signal?.aborted) throw new CaptainStandingError(0, cancelledCode);
    return body;
  });
}

export async function readApprovedCaptainStanding(
  origin: string, bearer: string, role: "customer" | "captain", actorId: string, signal?: AbortSignal,
): Promise<CaptainStanding> {
  if (role !== "customer" && role !== "captain") throw new CaptainStandingError(400, "INVALID_REQUEST");
  const operation = role === "customer" ? dshOperations.getCurrentCustomerCaptainEligibility : dshOperations.getCurrentCaptainStanding;
  return captainStandingFrom(await currentStanding(origin, bearer, operation, actorId, signal), actorId);
}

export async function readCaptainApplication(
  origin: string, bearer: string, actorId: string, signal?: AbortSignal,
): Promise<CaptainApplicationStatus> {
  const body = await currentStanding(origin, bearer, dshOperations.getCurrentCustomerCaptainApplication, actorId, signal);
  return standingFrom(body, actorId, "OWNER_RESPONSE_INVALID").status;
}

export async function requestCaptainApplication(
  origin: string, bearer: string, actorId: string, signal?: AbortSignal,
): Promise<CaptainApplicationStatus> {
  const body = await currentStanding(origin, bearer, dshOperations.applyCurrentCustomerForCaptainStanding, actorId, signal);
  return standingFrom(body, actorId, "OPERATION_RESULT_UNKNOWN").status;
}

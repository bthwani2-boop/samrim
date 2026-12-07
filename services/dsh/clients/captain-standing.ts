import { captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, IdentityClientError, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
/** DSH current standing is separate from the Identity Captain role. */
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";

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

// DSH owns the exact numeric domain and reserves the final safety revisions.
export function captainStandingVersionValid(status: string, version: unknown): version is number {
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return false;
  switch (status) {
    case "PENDING": case "APPROVED": return version <= Number.MAX_SAFE_INTEGER - 2;
    case "SUSPENDED": return version <= Number.MAX_SAFE_INTEGER - 1;
    case "REVOKED": return true;
    default: return false;
  }
}

function standingFrom(value: unknown, actorId: string, invalidCode: string): CurrentStanding {
  const invalid = () => new CaptainStandingError(502, invalidCode);
  const record = captureJsonRecord(value);
  if (!isIdentityActorId(actorId) || !record || !exactJsonKeys(record, ["actorId", "status", "version"])) throw invalid();
  const { actorId: actualActor, status, version } = record;
  if (actualActor !== actorId || (status !== "PENDING" && status !== "APPROVED") ||
    !captainStandingVersionValid(status, version)) throw invalid();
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
  if (!isIdentityActorId(actorId)) throw new CaptainStandingError(400, "INVALID_REQUEST");
  if (!isIdentityCredential(bearer)) {
    throw new CaptainStandingError(401, "UNAUTHORIZED");
  }

  try {
    return await privateOwnerRequest(origin, operation.path, bearer, operation.method, undefined, signal, [200], 4096);
  } catch (error) {
    if (!(error instanceof DshPublicError)) throw error;
    throw new CaptainStandingError(error.status, error.code === "DSH_ENDPOINT_NOT_CONFIGURED" ? "DSH_ENDPOINT_INVALID" : error.code);
  }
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

/** DSH standing uses the same owner grant and settlement as all browser
 * DSH operations; only the Captain projection and error contract differ. */
export async function readBrowserCaptainStanding(identityOrigin: string, dshOrigin: string,
  session: BrowserIdentitySession, signal: AbortSignal): Promise<{ value: CaptainStanding; expiresAt: number }> {
  try {
    const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["captain"]);
    const actorId = admitted.actorId;
    const operation = "getCurrentCaptainStanding";
    return await execute(signal, operation, dshOperations[operation].path, undefined,
      value => captainStandingFrom(value, actorId), 4096);
  } catch (error) {
    if (error instanceof DshPublicError) {
      throw new CaptainStandingError(error.status, error.code === "UNAUTHENTICATED" ? "UNAUTHORIZED" : error.code);
    }
    if (error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED") {
      throw new CaptainStandingError(error.status, error.code);
    }
    throw error;
  }
}

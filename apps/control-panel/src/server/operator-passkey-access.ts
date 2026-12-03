import {
  IdentityClientError,
  identitySessionExpiryMilliseconds,
  isIdentityCredential,
  isIdentitySessionDenied,
  type OperatorPermissionRevision,
  readEffectiveOperatorPermission,
  readVerifiedIdentitySession,
  reviewOriginalOperatorPermissions,
} from "@bthwani/identity";
import { type OperatorPermission, operatorPermissions } from "../features/session/operator-permissions.ts";
import type { OperatorPasskeyConfig } from "./operator-passkey-config.ts";

type VerifiedOperatorWorkspaceAccess = Readonly<{
  actorId: string;
  sessionExpiresAt: string;
  grants: readonly OperatorPermission[];
}>;

type AccessFailure = { status: "signed-out" | "unavailable" };
type PermissionOutcome = "granted" | "denied" | AccessFailure["status"];
export type OperatorAccessState = { status: "verified"; access: VerifiedOperatorWorkspaceAccess } | AccessFailure;

function ownerFailure(error: unknown): AccessFailure["status"] {
  return isIdentitySessionDenied(error)
    ? "signed-out" : "unavailable";
}

// Identity alone admits current principals and effective grants. Local elapsed
// time makes the projection unavailable, not an authoritative session refusal.
// Cookie Max-Age rounding belongs to cookie delivery, not access admission.
export async function readOperatorAccessState(
  config: OperatorPasskeyConfig,
  accessToken: string,
): Promise<OperatorAccessState> {
  if (!isIdentityCredential(accessToken)) return { status: "signed-out" };
  try {
    const principal = await readVerifiedIdentitySession(config.identityOrigin, accessToken, AbortSignal.timeout(5000));
    if (principal.role !== "operator") return { status: "signed-out" };
    const initialExpiry = identitySessionExpiryMilliseconds(principal.sessionExpiresAt);
    if (initialExpiry === null || initialExpiry <= Date.now()) return { status: "unavailable" };

    const signal = AbortSignal.timeout(5000);
    const outcomes = await Promise.all(operatorPermissions.map(async (permission): Promise<PermissionOutcome> => {
      try {
        return await readEffectiveOperatorPermission(config.identityOrigin, accessToken, principal.actorId, permission, signal)
          ? "granted" : "denied";
      } catch (error) {
        return ownerFailure(error);
      }
    }));
    if (outcomes.includes("signed-out")) return { status: "signed-out" };
    if (outcomes.includes("unavailable") || initialExpiry <= Date.now()) return { status: "unavailable" };

    // Recheck the same bearer after grant reads. Never extend the admitted
    // deadline beyond either owner receipt.
    const latest = await readVerifiedIdentitySession(config.identityOrigin, accessToken, AbortSignal.timeout(5000));
    const latestExpiry = identitySessionExpiryMilliseconds(latest.sessionExpiresAt);
    if (latest.actorId !== principal.actorId || latest.role !== principal.role || latestExpiry === null ||
        Math.min(initialExpiry, latestExpiry) <= Date.now()) {
      return { status: "unavailable" };
    }
    return {
      status: "verified",
      access: {
        actorId: principal.actorId,
        sessionExpiresAt: latestExpiry < initialExpiry ? latest.sessionExpiresAt : principal.sessionExpiresAt,
        grants: operatorPermissions.filter((_, index) => outcomes[index] === "granted"),
      },
    };
  } catch (error) {
    return { status: ownerFailure(error) };
  }
}

// The original-Operator review has its own owner authority. A failed read of
// the current actor is not evidence of an ordinary Operator or a missing grant.
export type OriginalOperatorPermissionState =
  | { status: "verified"; actorId: string; permissions: OperatorPermissionRevision[] }
  | { status: "signed-out" | "denied" | "unavailable" };

export async function readOriginalOperatorPermissionState(
  config: OperatorPasskeyConfig, bearer: string, actorId: string,
): Promise<OriginalOperatorPermissionState> {
  try {
    const permissions = await reviewOriginalOperatorPermissions(config.identityOrigin,
      bearer, actorId, AbortSignal.timeout(4000));
    return { status: "verified", actorId, permissions };
  } catch (error) {
    if (error instanceof IdentityClientError) {
      if (isIdentitySessionDenied(error)) return { status: "signed-out" };
      if (error.status === 403 && error.code === "FORBIDDEN") return { status: "denied" };
    }
    return { status: "unavailable" };
  }
}

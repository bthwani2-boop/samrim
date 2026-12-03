import {
  IdentityClientError,
  identitySessionExpiryMilliseconds,
  isIdentityCredential,
  type OperatorPermissionRevision,
  readEffectiveOperatorPermission,
  readVerifiedIdentitySession,
  reviewOriginalOperatorPermissions,
} from "@bthwani/identity";
import { type OperatorPermission, operatorPermissions } from "../features/session/operator-permissions.ts";
import type { OperatorPasskeyConfig } from "./operator-passkey-config.ts";
import { cookieLifetimeSeconds } from "./operator-passkey-validation.ts";

type VerifiedOperatorWorkspaceAccess = Readonly<{
  actorId: string;
  sessionExpiresAt: string;
  grants: readonly OperatorPermission[];
}>;

type AccessFailure = { status: "signed-out" | "unavailable" };
type PermissionOutcome = "granted" | "denied" | AccessFailure["status"];
export type OperatorAccessState = { status: "verified"; access: VerifiedOperatorWorkspaceAccess } | AccessFailure;

function ownerFailure(error: unknown): AccessFailure["status"] {
  return error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED"
    ? "signed-out" : "unavailable";
}

// Identity alone admits current principals and effective grants. A malformed
// or unavailable reply cannot become a definitive sign-out or missing grant.
export async function readOperatorAccessState(
  config: OperatorPasskeyConfig,
  accessToken: string,
): Promise<OperatorAccessState> {
  if (!isIdentityCredential(accessToken)) return { status: "signed-out" };
  try {
    const principal = await readVerifiedIdentitySession(config.identityOrigin, accessToken, AbortSignal.timeout(5000));
    const initialExpiry = identitySessionExpiryMilliseconds(principal.sessionExpiresAt);
    if (principal.role !== "operator" || initialExpiry === null || cookieLifetimeSeconds(principal.sessionExpiresAt) <= 0) {
      return { status: "signed-out" };
    }
    const signal = AbortSignal.timeout(5000);
    const outcomes = await Promise.all(operatorPermissions.map(async (permission): Promise<PermissionOutcome> => {
      try {
        return await readEffectiveOperatorPermission(config.identityOrigin, accessToken, principal.actorId, permission, signal)
          ? "granted" : "denied";
      } catch (error) {
        return ownerFailure(error);
      }
    }));
    if (outcomes.includes("signed-out") || cookieLifetimeSeconds(principal.sessionExpiresAt) <= 0) {
      return { status: "signed-out" };
    }
    if (outcomes.includes("unavailable")) return { status: "unavailable" };

    // Permission changes invalidate the affected Identity session. Admit the
    // collected grants only after a fresh read of the same bearer and principal.
    const latest = await readVerifiedIdentitySession(config.identityOrigin, accessToken, AbortSignal.timeout(5000));
    const latestExpiry = identitySessionExpiryMilliseconds(latest.sessionExpiresAt);
    if (latest.actorId !== principal.actorId || latest.role !== principal.role || latestExpiry === null) {
      return { status: "unavailable" };
    }
    const sessionExpiresAt = latestExpiry < initialExpiry ? latest.sessionExpiresAt : principal.sessionExpiresAt;
    if (cookieLifetimeSeconds(sessionExpiresAt) <= 0) return { status: "signed-out" };
    return {
      status: "verified",
      access: {
        actorId: principal.actorId,
        sessionExpiresAt,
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
      if (error.status === 401 && error.code === "UNAUTHORIZED") return { status: "signed-out" };
      if (error.status === 403 && error.code === "FORBIDDEN") return { status: "denied" };
    }
    return { status: "unavailable" };
  }
}

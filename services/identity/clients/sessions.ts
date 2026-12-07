import { identityOperations } from "./generated/identity-operations.ts";
import type { VerifiedIdentitySession } from "./identity-evidence.ts";
import { constrainIdentitySessionLifetime, createIdentityExpiryClock, identitySessionClock, sessionExpiryMilliseconds, sessionFrom } from "./identity-evidence.ts";
import { IdentityClientError } from "./owner-response.ts";
import { ownerRequest } from "./transport.ts";

export async function revokeVerifiedIdentitySession(
  baseUrl: string, bearer: string, signal?: AbortSignal,
): Promise<void> {
  await ownerRequest(baseUrl, identityOperations.revokeCurrentIdentitySession.path, bearer, "DELETE", 204, signal);
}
export async function readVerifiedIdentitySession(
  baseUrl: string, bearer: string, signal?: AbortSignal,
): Promise<VerifiedIdentitySession> {
  const now = createIdentityExpiryClock();
  return sessionFrom(await ownerRequest(baseUrl, identityOperations.getVerifiedIdentitySession.path, bearer, "GET", 200, signal), now);
}

// Only a definitive contracted Identity denial establishes that a session
// credential is no longer usable; unknown outcomes must remain unresolved.
export function isIdentitySessionDenied(error: unknown): boolean {
  return error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED";
}

/** Exact Identity authorization refusal, not proof of credential revocation. */
export function isIdentityPermissionDenied(error: unknown): boolean {
  return error instanceof IdentityClientError && error.status === 403 && error.code === "FORBIDDEN";
}

/** A different session family is not proof that the former credential was revoked. */
export function isIdentitySessionContextChanged(error: unknown): boolean {
  return error instanceof IdentityClientError && error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED";
}

/** An initiating session context cannot authorize further presentation or requests. */
export function isIdentitySessionContextLost(error: unknown): boolean {
  return isIdentitySessionDenied(error) || isIdentitySessionContextChanged(error);
}

export async function confirmIdentityRevocation(action: () => Promise<void>): Promise<void> {
  try { await action(); } catch (error) { if (!isIdentitySessionDenied(error)) throw error; }
}

const staleObservation = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");

// One observation-only settlement foundation for native session observations.
// The caller supplies its exact context check and the original owner
// observation. Neither the peer result nor a local clock can renew authority.
export function createNativeIdentitySettlement(
  receipt: VerifiedIdentitySession,
  signal: AbortSignal,
  now: () => number,
  requireContext: () => Promise<unknown>,
  verify: () => Promise<VerifiedIdentitySession>,
) {
  function admit(value: unknown): VerifiedIdentitySession {
    try { return sessionFrom(value, now); } catch { throw staleObservation(); }
  }
  const initial = admit(receipt);
  const firstExpiry = sessionExpiryMilliseconds(initial.sessionExpiresAt);
  function requireLifetime(expiresAt: number | null, evidence = initial): number {
    const observed = identitySessionClock(evidence)();
    if (signal.aborted || !Number.isFinite(observed) || observed < 0 || expiresAt === null || expiresAt <= observed) throw staleObservation();
    return expiresAt;
  }
  async function requireCurrent() {
    requireLifetime(firstExpiry);
    await requireContext();
    requireLifetime(firstExpiry);
  }
  async function confirm() {
    await requireCurrent();
    let latest: VerifiedIdentitySession;
    try {
      latest = admit(await verify());
    } catch (error) {
      // An exact owner refusal must still belong to the initiating snapshot.
      if (isIdentitySessionDenied(error)) await requireCurrent();
      throw error;
    }
    const latestExpiry = sessionExpiryMilliseconds(latest.sessionExpiresAt);
    if (latest.role !== initial.role || latest.actorId !== initial.actorId || latest.familyId !== initial.familyId ||
        latestExpiry === null || firstExpiry === null) throw staleObservation();
    let session: VerifiedIdentitySession;
    try { session = constrainIdentitySessionLifetime(initial, latest); }
    catch { throw staleObservation(); }
    const expiresAt = Math.min(firstExpiry, latestExpiry);
    requireLifetime(expiresAt, session);
    await requireContext();
    requireLifetime(expiresAt, session);
    return Object.freeze({ session, expiresAt });
  }
  return { requireCurrent, confirm };
}

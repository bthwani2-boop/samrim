import { identityOperations } from "./generated/identity-operations.ts";
import type { VerifiedIdentitySession } from "./identity-evidence.ts";
import { createIdentityExpiryClock, sessionFrom } from "./identity-evidence.ts";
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

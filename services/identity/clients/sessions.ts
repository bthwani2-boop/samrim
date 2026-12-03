import { identityOperations } from "./generated/identity-operations.ts";
import { IdentityClientError, ownerRequest, sessionFrom } from "./transport.ts";
import type { VerifiedIdentitySession } from "./types.ts";

export async function revokeVerifiedIdentitySession(
  baseUrl: string, bearer: string, signal?: AbortSignal,
): Promise<void> {
  await ownerRequest(baseUrl, identityOperations.revokeCurrentIdentitySession.path, bearer, "DELETE", 204, signal);
}
export async function readVerifiedIdentitySession(
  baseUrl: string, bearer: string, signal?: AbortSignal,
): Promise<VerifiedIdentitySession> {
  return sessionFrom(await ownerRequest(baseUrl, identityOperations.getVerifiedIdentitySession.path, bearer, "GET", 200, signal));
}

// Only a definitive contracted Identity denial establishes that a session
// credential is no longer usable; unknown outcomes must remain unresolved.
export function isIdentitySessionDenied(error: unknown): boolean {
  return error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED";
}

export async function confirmIdentityRevocation(action: () => Promise<void>): Promise<void> {
  try { await action(); } catch (error) { if (!isIdentitySessionDenied(error)) throw error; }
}

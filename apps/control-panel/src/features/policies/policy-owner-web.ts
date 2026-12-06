import { createBrowserOperatorPolicies, DshPublicError } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError } from "@bthwani/identity";
import { operatorOwnerOrigins } from "../session/operator-browser-session.ts";

export function policyRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function policyOwner(session: BrowserIdentitySession) {
  return createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
}
export function policyLifetime(signal?: AbortSignal) {
  return AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
}
/** Interpret only SDK-admitted definitive owner outcomes. Unknown effects remain errors. */
export async function requestPolicyOwner<T>(run: () => Promise<{value: T}>): Promise<{status: 200; document: T} | {status: 400 | 401 | 403 | 409; document: null}> {
  try { return {status: 200, document: (await run()).value}; }
  catch (error) {
    if (error instanceof DshPublicError || error instanceof IdentityClientError) {
      const {status, code} = error;
      if ((status === 400 && ["INVALID_REQUEST", "INVALID_OPERATIONAL_CHANGE", "INVALID_STORE_REGISTRATION"].includes(code)) || (status === 401 && ["UNAUTHENTICATED", "UNAUTHORIZED"].includes(code)) || (status === 403 && ["FORBIDDEN", "STORE_OPERATION_FORBIDDEN"].includes(code)) || (status === 409 && ["OPERATIONAL_POLICY_VERSION_CONFLICT", "STORE_REGISTRATION_POLICY_CHANGED", "IDEMPOTENCY_KEY_REUSED"].includes(code))) return {status, document: null};
    }
    throw error;
  }
}

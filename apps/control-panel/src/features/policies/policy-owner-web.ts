import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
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

/** Both documents have already been admitted and detached by the DSH SDK.
 * At an equal revision their canonical projections must be identical.
 * A newer revision is valid readback evidence, never a second write.
 */
export function confirmsPolicyReadback(committed: {version: number}, current: {version: number}, signal: AbortSignal): boolean {
  return !signal.aborted && (current.version > committed.version ||
    (current.version === committed.version && JSON.stringify(current) === JSON.stringify(committed)));
}

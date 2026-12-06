import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";

export function policyLifetime(signal?: AbortSignal) {
  return AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
}

/** Map already-admitted SDK failures to presentation outcomes. Identity context
 * conflicts are not policy version conflicts. Never settle an aborted operation.
 */
export function policyRefusal(error: unknown, signal: AbortSignal): "conflict" | "denied" | "rejected" | "unknown" {
  if (signal.aborted) return "unknown";
  if (error instanceof DshPublicError || error instanceof IdentityClientError) {
    if (error.status === 401 || error.status === 403) return "denied";
    if (error.status === 400) return "rejected";
    if (error instanceof DshPublicError && error.status === 409) return "conflict";
  }
  return "unknown";
}

/** Both documents have already been admitted and detached by the DSH SDK.
 * At an equal revision their canonical projections must be identical.
 * A newer revision is valid readback evidence, never a second write.
 */
export function confirmsPolicyReadback(committed: {version: number}, current: {version: number}, signal: AbortSignal): boolean {
  return !signal.aborted && (current.version > committed.version ||
    (current.version === committed.version && JSON.stringify(current) === JSON.stringify(committed)));
}

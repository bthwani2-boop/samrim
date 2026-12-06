import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";

/** Presentation mapping of admitted store and city policy refusals.
 * A reused operation identity is not evidence of a version conflict or
 * permission to discard the original attempt. An aborted command is unknown.
 * The owner SDK remains responsible for transport/contract admission. */
export function storeCommandRefusal(error: unknown, signal?: AbortSignal): "rejected" | "denied" | "conflict" | "unknown" {
  if (signal?.aborted) return "unknown";
  if (!(error instanceof DshPublicError || error instanceof IdentityClientError)) return "unknown";
  const { status, code } = error;
  if ((status === 401 && ["UNAUTHENTICATED", "UNAUTHORIZED"].includes(code)) ||
      (status === 403 && ["FORBIDDEN", "STORE_OPERATION_FORBIDDEN"].includes(code))) return "denied";
  if (!(error instanceof DshPublicError)) return "unknown";
  if (status === 400 && ["INVALID_OPERATIONAL_CHANGE", "INVALID_STORE_REGISTRATION"].includes(code)) return "rejected";
  if ((status === 404 && code === "STORE_NOT_FOUND") ||
      (status === 409 && ["STORE_AVAILABILITY_VERSION_CONFLICT", "OPERATIONAL_POLICY_VERSION_CONFLICT", "STORE_REGISTRATION_POLICY_CHANGED"].includes(code))) return "conflict";
  return "unknown";
}

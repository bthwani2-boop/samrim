import { DshPublicError } from "@bthwani/dsh";
import { isIdentityPermissionDenied, isIdentitySessionDenied } from "@bthwani/identity";

export type DshCommandScope = "store-policy" | "catalog-category" | "catalog-vertical" | "captain-standing";
type Refusal =
  | { status: "denied"; httpStatus: 401 | 403 }
  | { status: "rejected" | "conflict" | "unknown" };

/** Presentation only: the owner SDK admits the operation-specific response.
 * An Identity failure cannot establish a DSH resource outcome. Preserve
 * unknown operations, including reused identities and interrupted attempts.
 * The resource scope determines the meaning of admitted DSH refusals. */
export function dshCommandRefusal(scope: DshCommandScope, error: unknown, signal?: AbortSignal): Refusal {
  if (signal?.aborted) return { status: "unknown" };
  if (isIdentitySessionDenied(error)) return { status: "denied", httpStatus: 401 };
  if (isIdentityPermissionDenied(error)) return { status: "denied", httpStatus: 403 };
  if (!(error instanceof DshPublicError)) return { status: "unknown" };
  const { status, code } = error;
  if (status === 401 && ["UNAUTHENTICATED", "UNAUTHORIZED"].includes(code)) return { status: "denied", httpStatus: 401 };
  if (status === 403 && (code === "FORBIDDEN" || (scope !== "captain-standing" && code === "STORE_OPERATION_FORBIDDEN"))) {
    return { status: "denied", httpStatus: 403 };
  }
  switch (scope) {
    case "store-policy":
      if (status === 400 && ["INVALID_OPERATIONAL_CHANGE", "INVALID_STORE_REGISTRATION"].includes(code)) return { status: "rejected" };
      if ((status === 404 && code === "STORE_NOT_FOUND") ||
        (status === 409 && ["STORE_AVAILABILITY_VERSION_CONFLICT", "OPERATIONAL_POLICY_VERSION_CONFLICT", "STORE_REGISTRATION_POLICY_CHANGED"].includes(code))) return { status: "conflict" };
      break;
    case "catalog-category":
    case "catalog-vertical":
      if (status === 400 && ["INVALID_REQUEST", "INVALID_OPERATIONAL_CHANGE"].includes(code)) return { status: "rejected" };
      if (scope === "catalog-category" && status === 404 && code === "STORE_NOT_FOUND") return { status: "rejected" };
      if (status === 409 && code === (scope === "catalog-category" ? "CATALOG_CATEGORY_CONFLICT" : "CATALOG_VERTICAL_CONFLICT")) return { status: "conflict" };
      break;
    case "captain-standing":
      if (status === 400 && code === "INVALID_REQUEST") return { status: "rejected" };
      if (status === 409 && code === "CAPTAIN_STANDING_VERSION_CONFLICT") return { status: "conflict" };
      break;
  }
  return { status: "unknown" };
}

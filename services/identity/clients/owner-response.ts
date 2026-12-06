import { exactJsonKeys } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";

export class IdentityClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, retryAfter?: string | null) {
    super(code);
    this.name = "IdentityClientError";
    this.status = status;
    this.code = code;
    if (status === 429 && code === "PHONE_CHALLENGE_LIMIT" &&
        typeof retryAfter === "string" && /^[1-9][0-9]{0,2}$/.test(retryAfter) && Number(retryAfter) <= 900) {
      this.retryAfterSeconds = Number(retryAfter);
    }
  }
}

export type Method = "GET" | "POST" | "PATCH" | "DELETE";

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

type IdentityOperation = keyof typeof identityOperations;

/** Resolve the generated owner operation once, including the admitted
 * permission path parameters. An unknown method/path has no refusal contract. */
function refusalOperation(path: string, method: Method): IdentityOperation | undefined {
  for (const [name, operation] of Object.entries(identityOperations) as [IdentityOperation, (typeof identityOperations)[IdentityOperation]][]) {
    if (operation.method !== method) continue;
    const template = operation.path.split("/");
    const segments = path.split("/");
    if (template.length === segments.length && template.every((part, index) =>
      part.startsWith("{") ? /^[A-Za-z0-9_-]+$/.test(segments[index] ?? "") : part === segments[index])) return name;
  }
  return undefined;
}

/** One owner refusal boundary. A status is not a receipt until the generated
 * operation and exact JSON error agree. Unknown, malformed and contradictory
 * responses never establish a command rejection or a retired session. */
export function confirmedOwnerError(path: string, method: Method, status: number, value: unknown, contextBound: boolean): string | undefined {
  const operation = refusalOperation(path, method);
  const failure = record(value);
  if (!operation || operation === "getIdentityDevelopmentHealth" ||
      !failure || !exactJsonKeys(failure, ["error"]) || typeof failure.error !== "string") return undefined;
  const code = failure.error;
  const is = (...names: IdentityOperation[]) => names.includes(operation);
  const browserFamily = is("getBrowserSession", "renewBrowserSession", "revokeBrowserSession", "getBrowserOperatorAccess", "reviewBrowserOriginalOperatorPermissions", "manageBrowserOriginalOperatorPermission");
  const persistentContext = contextBound && is("revokePersistentIdentitySession", "rotatePersistentIdentitySession");
  switch (status) {
    case 400:
      return code === "INVALID_REQUEST" ? code : undefined;
    case 401:
      return code === "UNAUTHORIZED" && !is("issueCustomerPhoneChallenge") ? code : undefined;
    case 403:
      switch (code) {
        case "FORBIDDEN": return code;
        case "VERIFICATION_REQUIRED":
          return is("admitVerifiedCurrentCustomerAsMerchant", "resumeVerifiedCurrentCustomerMerchantSession",
            "admitVerifiedCustomerAsApprovedCaptain", "resumeApprovedCaptainRoleSession", "verifyBrowserPhoneSession") ? code : undefined;
        case "MERCHANT_NOT_ACTIVE":
          return is("resumeVerifiedCurrentCustomerMerchantSession", "verifyBrowserPhoneSession") ? code : undefined;
        case "CAPTAIN_NOT_APPROVED":
          return is("admitVerifiedCustomerAsApprovedCaptain", "resumeApprovedCaptainRoleSession", "verifyBrowserPhoneSession") ? code : undefined;
        case "CAPTAIN_NOT_ACTIVE":
          return is("resumeApprovedCaptainRoleSession", "verifyBrowserPhoneSession") ? code : undefined;
        default: return undefined;
      }
    case 404:
      return code === "NOT_FOUND" && is("getEffectiveOperatorPermission", "reviewOriginalOperatorPermissions", "manageOriginalOperatorPermission", "reviewBrowserOriginalOperatorPermissions", "manageBrowserOriginalOperatorPermission") ? code : undefined;
    case 409:
      switch (code) {
        case "SESSION_CONTEXT_CHANGED":
          return browserFamily || persistentContext || (contextBound && is("issueBrowserOwnerGrant")) ? code : undefined;
        case "SIGN_OUT_REQUIRED":
          return is("verifyBrowserPhoneSession", "beginBrowserOperatorPasskey", "finishBrowserOperatorPasskey", "beginBrowserOperatorBootstrap", "finishBrowserOperatorBootstrap", "beginBrowserOperatorRecovery", "finishBrowserOperatorRecovery") ? code : undefined;
        case "ALREADY_PROVISIONED":
          return is("admitVerifiedCurrentCustomerAsMerchant", "admitVerifiedCustomerAsApprovedCaptain") ? code : undefined;
        case "CONFLICT":
          return is("manageOriginalOperatorPermission", "manageBrowserOriginalOperatorPermission", "establishPersistentIdentitySession", "rotatePersistentIdentitySession",
            "verifyBrowserPhoneSession", "renewBrowserSession", "revokeBrowserSession") ? code : undefined;
        default: return undefined;
      }
    case 429:
      return code === "PHONE_CHALLENGE_LIMIT" && is("issueCustomerPhoneChallenge") ? code : undefined;
    case 503:
      return code === "OWNER_UNAVAILABLE" ? code : undefined;
    default:
      return undefined;
  }
}

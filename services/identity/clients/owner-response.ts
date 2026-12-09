import { captureJsonRecord } from "@bthwani/http-json";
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

/** Resolve the owner refusal contract before acquiring a response body.
 * The same exact code set admits the receipt; an empty set has no evidence
 * to read. Status alone never establishes a command rejection. */
export function ownerRefusal(path: string, method: Method, status: number, contextBound: boolean): ((value: unknown) => string | undefined) | undefined {
  const operation = refusalOperation(path, method);
  if (!operation || operation === "getIdentityDevelopmentHealth") return undefined;
  const is = (...names: IdentityOperation[]) => names.includes(operation);
  const browserFamily = is("getBrowserSession", "renewBrowserSession", "revokeBrowserSession", "getBrowserOperatorAccess", "reviewBrowserOriginalOperatorPermissions", "manageBrowserOriginalOperatorPermission");
  const persistentContext = contextBound && is("revokePersistentIdentitySession", "rotatePersistentIdentitySession");
  const codes: string[] = [];
  switch (status) {
    case 400:
      codes.push("INVALID_REQUEST");
      break;
    case 401:
      if (!is("issueCustomerPhoneChallenge")) codes.push("UNAUTHORIZED");
      break;
    case 403:
      codes.push("FORBIDDEN");
      if (is("admitVerifiedCurrentCustomerAsMerchant", "resumeVerifiedCurrentCustomerMerchantSession",
        "admitVerifiedCustomerAsApprovedCaptain", "resumeApprovedCaptainRoleSession", "verifyBrowserPhoneSession")) codes.push("VERIFICATION_REQUIRED");
      if (is("resumeVerifiedCurrentCustomerMerchantSession", "verifyBrowserPhoneSession")) codes.push("MERCHANT_NOT_ACTIVE");
      if (is("admitVerifiedCustomerAsApprovedCaptain", "resumeApprovedCaptainRoleSession", "verifyBrowserPhoneSession")) codes.push("CAPTAIN_NOT_APPROVED");
      if (is("resumeApprovedCaptainRoleSession", "verifyBrowserPhoneSession")) codes.push("CAPTAIN_NOT_ACTIVE");
      break;
    case 404:
      if (is("getEffectiveOperatorPermission", "reviewOriginalOperatorPermissions", "manageOriginalOperatorPermission",
        "reviewBrowserOriginalOperatorPermissions", "manageBrowserOriginalOperatorPermission")) codes.push("NOT_FOUND");
      break;
    case 409:
      if (browserFamily || persistentContext || (contextBound && is("issueBrowserOwnerGrant"))) codes.push("SESSION_CONTEXT_CHANGED");
      if (is("verifyBrowserPhoneSession", "beginBrowserOperatorPasskey", "finishBrowserOperatorPasskey",
        "beginBrowserOperatorBootstrap", "finishBrowserOperatorBootstrap", "beginBrowserOperatorRecovery", "finishBrowserOperatorRecovery")) codes.push("SIGN_OUT_REQUIRED");
      if (is("admitVerifiedCurrentCustomerAsMerchant", "admitVerifiedCustomerAsApprovedCaptain")) codes.push("ALREADY_PROVISIONED");
      if (is("manageOriginalOperatorPermission", "manageBrowserOriginalOperatorPermission", "establishPersistentIdentitySession",
        "rotatePersistentIdentitySession", "verifyBrowserPhoneSession", "renewBrowserSession", "revokeBrowserSession")) codes.push("CONFLICT");
      break;
    case 429:
      if (is("issueCustomerPhoneChallenge")) codes.push("PHONE_CHALLENGE_LIMIT");
      break;
    case 503:
      codes.push("OWNER_UNAVAILABLE");
      break;
  }
  if (codes.length === 0) return undefined;
  return (value) => {
    const failure = captureJsonRecord(value, ["error"]);
    return failure && typeof failure.error === "string" && codes.includes(failure.error) ? failure.error : undefined;
  };
}

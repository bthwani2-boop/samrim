import { exactJsonKeys } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";
import { issuedSessionFrom } from "./identity-evidence.ts";
import { IdentityClientError } from "./owner-response.ts";
import { ownerRequest } from "./transport.ts";
import type { IssuedRoleSession } from "./types.ts";

const canonicalPhone = /^\+9677[01237][0-9]{7}$/;
const phoneTicket = /^[a-f0-9]{48}$/;
const phoneCode = /^[0-9]{6}$/;

/** Accept local or international Yemeni mobile input and return the owner format. */
export function normalizeYemeniMobile(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const digits = value.trim().replace(/[٠-٩۰-۹]/g, digit =>
    String(digit.charCodeAt(0) - (digit <= "٩" ? 0x660 : 0x6f0)));
  const canonical = /^7[01237][0-9]{7}$/.test(digits) ? "+967" + digits : digits;
  return canonicalPhone.test(canonical) ? canonical : undefined;
}

export function parseCustomerPhoneChallenge(result: unknown): string {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  }
  const record = result as Record<string, unknown>;
  if (!exactJsonKeys(record, ["ticket"]) || typeof record.ticket !== "string" || !phoneTicket.test(record.ticket)) {
    throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return record.ticket;
}

export async function issueCustomerPhoneChallenge(
  baseUrl: string, phone: string, signal?: AbortSignal,
): Promise<string> {
  if (typeof phone !== "string" || !canonicalPhone.test(phone)) {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  return parseCustomerPhoneChallenge(await ownerRequest(baseUrl, identityOperations.issueCustomerPhoneChallenge.path, null,
    "POST", 201, signal, { phone }));
}

/** Exact wire code admission, shared by all phone entry surfaces and SDK exchanges. */
export function isIdentityPhoneCode(value: unknown): value is string {
  return typeof value === "string" && value.length === 6 && phoneCode.test(value);
}

export function validatePhoneProof(ticket: unknown, code: unknown): void {
  if (typeof ticket !== "string" || !phoneTicket.test(ticket) ||
      !isIdentityPhoneCode(code)) {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
}

export async function verifyCustomerPhoneChallenge(
  baseUrl: string, ticket: string, code: string, signal?: AbortSignal,
): Promise<IssuedRoleSession> {
  validatePhoneProof(ticket, code);
  return issuedSessionFrom(await ownerRequest(baseUrl, identityOperations.verifyCustomerPhoneChallenge.path, null,
    "POST", 200, signal, { ticket, code }));
}

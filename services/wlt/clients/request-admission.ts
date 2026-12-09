import { isPublicId } from "@bthwani/dsh";
import { parseExplicitHttpOrigin } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId, isIdentityCredential, isIdentityOwnerGrant } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { decodeFundingHistoryCursor } from "./funding-cursor.ts";
import { wltBrowserGrantRoles, wltOperations } from "./generated/wlt-operations.ts";
import { isolatedWltAddress } from "./native-connection.ts";

/** Default direct browser origin for isolated development; SDK admission remains independent. */
export const wltDevelopmentBrowserOrigin = "http://wlt.bthwani.localhost:3213";

/** Resolve the explicit browser build setting once at the WLT owner.
 * Undefined selects the development default; empty or foreign values are
 * never repaired. Role and destination admission remain at dispatch. */
export function resolveWltBrowserOrigin(configured: string | undefined): string {
  return configured === undefined ? wltDevelopmentBrowserOrigin : configured;
}

export type FinancialOperation = Exclude<keyof typeof wltOperations, "getWltDevelopmentHealth">;
type FinancialRole = BrowserIdentitySession["role"];
type FinancialMethod = "GET" | "POST";
type OperationPolicy = Readonly<{ role: FinancialRole; cursor?: true }>;

// Identity's generated role projection binds each WLT operation.
// Cursor rules and resource authorization remain WLT-owned.
const financialOperations = Object.keys(wltBrowserGrantRoles) as FinancialOperation[];

function operationPolicy(method: FinancialMethod, path: string): OperationPolicy | undefined {
  const segments = path.split("/");
  for (const operation of financialOperations) {
    const { method: expectedMethod, path: template } = wltOperations[operation];
    if (expectedMethod !== method) continue;
    const expected = template.split("/");
    if (expected.length !== segments.length) continue;
    if (expected.every((part, index) => {
      const value = segments[index];
      if (part === "{storeID}") return isPublicId(value);
      if (part === "{checkoutID}" || part === "{assignmentID}" || part === "{withdrawalId}" || part === "{orderId}") return fundingIdValid(value);
      if (part === "{beneficiaryRole}") return value === "merchant" || value === "captain";
      if (part === "{actorId}") return isIdentityActorId(value);
      return part === value;
    })) return { role: wltBrowserGrantRoles[operation][0],
      ...(operation === "listCurrentCaptainPersonalFundingTransactions" || operation === "listCurrentCustomerWalletTransactions" ? {cursor:true} : {}) };
  }
  return undefined;
}

export function financialRoleAdmitted(operation: FinancialOperation, role: FinancialRole): boolean {
  return Object.hasOwn(wltBrowserGrantRoles, operation) && wltBrowserGrantRoles[operation][0] === role;
}

function nativeConnection(origin: unknown, bearer: unknown, financeCommand: boolean) {
  const address = isolatedWltAddress(origin);
  if (typeof origin !== "string" || !address || (financeCommand && address.host !== "127.0.0.1")) {
    throw new WltReadError(503);
  }
  if (!isIdentityCredential(bearer)) throw new WltReadError(401);
  return { root: new URL(origin), token: bearer };
}

export function browserWalletOriginAdmitted(origin: unknown, role: FinancialRole): boolean {
  if (role !== "customer" && role !== "captain" && role !== "merchant" && role !== "operator") return false;
  const caller = role === "operator" ? globalThis.location?.origin === "http://localhost:13000"
    : parseExplicitHttpOrigin(globalThis.location?.origin)?.hostname === role + ".bthwani.localhost";
  return caller && parseExplicitHttpOrigin(origin)?.hostname === "wlt.bthwani.localhost";
}

function browserConnection(origin: unknown, grant: unknown, role: FinancialRole, policy: OperationPolicy | undefined) {
  if (typeof origin !== "string" || !browserWalletOriginAdmitted(origin, role)) throw new WltReadError(503);
  if (!policy || policy.role !== role) throw new WltReadError(403);
  if (!isIdentityOwnerGrant(grant)) {
    throw new WltReadError(401);
  }
  return { root: new URL(origin), token: grant };
}

// The same resolved operation controls native and browser admission, allowed
// cursor use and the response bound. Paths are never repaired or normalized.
export function admitRequest(origin: unknown, bearer: unknown, method: FinancialMethod, path: unknown,
  cursor?: string, body?: string, browserRole?: FinancialRole) {
  if (typeof path !== "string" || (method !== "GET" && method !== "POST")) throw new WltReadError(503);
  const policy = operationPolicy(method, path);
  let connection: ReturnType<typeof nativeConnection>;
  if (browserRole !== undefined) {
    connection = browserConnection(origin, bearer, browserRole, policy);
  } else if (method === "POST") {
    if (!policy) throw new WltReadError(503);
    connection = nativeConnection(origin, bearer, policy.role === "operator");
  } else {
    connection = nativeConnection(origin, bearer, false);
  }
  if (!policy) throw new WltReadError(503);
  if (method === "POST" && (typeof body !== "string" || body.length === 0)) throw new WltReadError(400);
  const { root, token } = connection;
  const url = new URL(path, root);
  if (url.origin !== root.origin) throw new WltReadError(503);
  if (cursor !== undefined) {
    if (!policy.cursor) throw new WltReadError(400);
    decodeFundingHistoryCursor(cursor, 400);
    url.searchParams.set("cursor", cursor);
  }
  return { url, token, maxBytes: policy.cursor ? 8192 : 4096 };
}

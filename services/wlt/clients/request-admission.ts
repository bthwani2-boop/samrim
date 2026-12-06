import { isPublicId } from "@bthwani/dsh";
import { type BrowserIdentitySession, isIdentityCredential } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { fundingIdValid, isolatedWltAddress } from "./validation.ts";

export type FinancialOperation = Exclude<keyof typeof wltOperations, "getWltDevelopmentHealth">;
type FinancialRole = BrowserIdentitySession["role"];
type FinancialMethod = "GET" | "POST";
type OperationPolicy = Readonly<{ role: FinancialRole; cursor?: true }>;

// OpenAPI supplies every method and path. This exhaustive table adds only
// the SDK's role and cursor admission; no independent route vocabulary.
const policies: Readonly<Record<FinancialOperation, OperationPolicy>> = {
  getCurrentCaptainPersonalFundingBalance: { role: "captain" },
  getCurrentCustomerOrderPaymentAllocation: { role: "customer" },
  getCurrentCustomerWalletBalance: { role: "customer" },
  getOperatorCommercialAgreementReview: { role: "operator" },
  getOwnedMerchantCommercialAgreementReview: { role: "merchant" },
  listCurrentCaptainPersonalFundingTransactions: { role: "captain", cursor: true },
  listCurrentCustomerWalletTransactions: { role: "customer", cursor: true },
  recordIsolatedFinanceAgreementDecision: { role: "operator" },
  recordIsolatedFinanceAgreementProposal: { role: "operator" },
  recordIsolatedMerchantAgreementDecision: { role: "merchant" },
};
const financialOperations = Object.keys(policies) as FinancialOperation[];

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
      if (part === "{checkoutID}") return fundingIdValid(value);
      return part === value;
    })) return policies[operation];
  }
  return undefined;
}

export function financialRoleAdmitted(operation: FinancialOperation, role: FinancialRole): boolean {
  return Object.hasOwn(policies, operation) && policies[operation].role === role;
}

function nativeConnection(origin: unknown, bearer: unknown, financeCommand: boolean) {
  const address = isolatedWltAddress(origin);
  if (typeof origin !== "string" || !address || (financeCommand && address.host !== "127.0.0.1")) {
    throw new WltReadError(503);
  }
  if (!isIdentityCredential(bearer)) throw new WltReadError(401);
  return { root: new URL(origin), token: bearer };
}

// Native command preflight and exchange use the same contracted operation.
export function admitAgreementCommandConnection(origin: unknown, bearer: unknown, path: unknown) {
  const policy = typeof path === "string" ? operationPolicy("POST", path) : undefined;
  if (!policy) throw new WltReadError(503);
  return nativeConnection(origin, bearer, policy.role === "operator");
}

function isolatedBrowserOrigin(value: unknown, host: string): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return value === url.origin && url.protocol === "http:" && url.hostname === host &&
      /^[1-9][0-9]{0,4}$/.test(url.port) && Number(url.port) <= 65535;
  } catch { return false; }
}

export function browserWalletOriginAdmitted(origin: unknown, role: FinancialRole): boolean {
  if (role !== "customer" && role !== "captain" && role !== "merchant" && role !== "operator") return false;
  const caller = role === "operator" ? globalThis.location?.origin === "http://localhost:13000"
    : isolatedBrowserOrigin(globalThis.location?.origin, role + ".bthwani.localhost");
  return caller && isolatedBrowserOrigin(origin, "wlt.bthwani.localhost");
}

function browserConnection(origin: unknown, grant: unknown, role: FinancialRole, policy: OperationPolicy | undefined) {
  if (typeof origin !== "string" || !browserWalletOriginAdmitted(origin, role)) throw new WltReadError(503);
  if (!policy || policy.role !== role) throw new WltReadError(403);
  if (typeof grant !== "string" || grant.length !== 91 || !/^[A-Za-z0-9_-]{90}[AEIMQUYcgkosw048]$/.test(grant)) {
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
    if (!policy.cursor || typeof cursor !== "string" || !/^[A-Za-z0-9_-]{20,240}$/.test(cursor)) throw new WltReadError(400);
    url.searchParams.set("cursor", cursor);
  }
  return { url, token, maxBytes: policy.cursor ? 8192 : 4096 };
}

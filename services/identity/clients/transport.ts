import { decodeHTTPText, discardResponse, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";
import { type IdentityOperatorPermission, type IdentityRole, type IssuedRoleSession, identityOperatorPermissions, type VerifiedIdentitySession } from "./types.ts";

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

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Payload = Record<string, string | number>;
type BrowserPayload = Payload | { ceremonyId: string; credential: Record<string, unknown>; proof?: string };
type Representation = "json" | "empty";
type BrowserOperation = "beginBrowserOperatorBootstrap" | "finishBrowserOperatorBootstrap" | "beginBrowserOperatorRecovery" | "finishBrowserOperatorRecovery" | "reviewBrowserOriginalOperatorPermissions" | "manageBrowserOriginalOperatorPermission" | "getBrowserOperatorAccess" | "getBrowserSession" | "verifyBrowserPhoneSession" | "beginBrowserOperatorPasskey" | "finishBrowserOperatorPasskey" | "renewBrowserSession" | "revokeBrowserSession" | "issueBrowserOwnerGrant";
const browserOwnerOperations = {
  listCurrentCustomerCarts: ["customer"],
  getCurrentCustomerCart: ["customer"],
  estimateCurrentCustomerCartMerchandise: ["customer"],
  replaceCurrentCustomerCart: ["customer"],
  listCurrentCustomerCheckoutIntents: ["customer"],
  readCurrentCustomerCheckoutIntent: ["customer"],
  recordCurrentCustomerCheckoutIntent: ["customer"],
  listCurrentCustomerOrders: ["customer"],
  readOrderPreparation: ["customer", "operator"],
  listCurrentCustomerAddresses: ["customer"],
  getCurrentCustomerAddress: ["customer"],
  saveCurrentCustomerAddress: ["customer"],
  evaluateCurrentCustomerDeliveryAddress: ["customer"],
  reviewCurrentCustomerCheckout: ["customer"],
  readCurrentCustomerCheckoutComposition: ["customer"],
  recordCurrentCustomerCheckoutComposition: ["customer"],
  listCurrentCustomerFavoriteStores: ["customer"],
  getCurrentCustomerFavoriteStore: ["customer"],
  setCurrentCustomerFavoriteStore: ["customer"],
  getCityStoreOperationalPolicy: ["operator"],
  replaceCityStoreOperationalPolicy: ["operator"],
  listCityStoreOperationalPolicyHistory: ["operator"],
  getCityDeliveryPolicy: ["operator"],
  replaceCityDeliveryPolicy: ["operator"],
  previewCityDeliveryPolicy: ["operator"],
  getCityFulfillmentPolicy: ["operator"],
  replaceCityFulfillmentPolicy: ["operator"],
  getOperatorStoreRegistrationPolicy: ["operator"],
  changeOperatorStoreRegistrationPolicy: ["operator"],
  listOperatorStoreRegistrationPolicyHistory: ["operator"],
  getCurrentCaptainStanding: ["captain"],
  listOperatorCatalogVerticals: ["operator"],
  changeOperatorCatalogVertical: ["operator"],
  listOperatorCatalogCategories: ["operator"],
  changeOperatorCatalogCategory: ["operator"],
  listOperatorSharedCatalogProducts: ["operator"],
  createOperatorSharedCatalogDraft: ["operator"],
  listOperatorCaptainStandings: ["operator"],
  listOperatorStorePublicationReview: ["operator"],
  listOperatorCaptainInterest: ["operator"],
  markOperatorCaptainInterestContacted: ["operator"],
  getOperatorCaptainStanding: ["operator"],
  changeCaptainStandingByAuthorizedOperator: ["operator"],
  listCurrentMerchantStores: ["merchant"],
  getMerchantStoreProfile: ["merchant"],
  changeMerchantStoreProfile: ["merchant"],
  getStoreOperationalAvailability: ["merchant", "operator"],
  updateStoreOperationalAvailability: ["merchant", "operator"],
  getMerchantStoreRegistrationOptions: ["merchant"],
  registerMerchantStore: ["merchant"],
  getMerchantStoreRegistrationReceipt: ["merchant"],
  listCurrentMerchantStoreCatalog: ["merchant"],
  createCurrentMerchantCatalogDraft: ["merchant"],
  listCurrentMerchantSharedVariants: ["merchant"],
  attachCurrentMerchantSharedVariant: ["merchant"],
  updateCurrentMerchantCatalogDraft: ["merchant"],
  readCurrentMerchantCatalogDraftHistory: ["merchant"],
  readCurrentMerchantInventorySummary: ["merchant"],
  readMerchantCatalogImport: ["merchant"],
  startMerchantCatalogImport: ["merchant"],
  advanceMerchantCatalogImport: ["merchant"],
  listMerchantEmployees: ["merchant"],
  registerMerchantEmployee: ["merchant"],
  getMerchantEmployee: ["merchant"],
  changeMerchantEmployeeProfile: ["merchant"],
  listMerchantEmployeeProfileChanges: ["merchant"],
  getMerchantEmployeeRegistrationAudit: ["merchant"],
  getOperatorStoreFinancialStanding: ["operator"],
  listCompanyEmployees: ["operator"],
  registerCompanyEmployee: ["operator"],
  getCompanyEmployee: ["operator"],
  changeCompanyEmployeeProfile: ["operator"],
  listCompanyEmployeeProfileChanges: ["operator"],
  getCompanyEmployeeRegistrationAudit: ["operator"],
  getOperatorCommercialAgreementReview: ["operator"],
  recordIsolatedFinanceAgreementProposal: ["operator"],
  recordIsolatedFinanceAgreementDecision: ["operator"],
  getOwnedMerchantCommercialAgreementReview: ["merchant"],
  recordIsolatedMerchantAgreementDecision: ["merchant"],
  getCurrentCustomerWalletBalance: ["customer"],
  listCurrentCustomerWalletTransactions: ["customer"],
  getCurrentCustomerOrderPaymentAllocation: ["customer"],
  getCurrentCaptainPersonalFundingBalance: ["captain"],
  listCurrentCaptainPersonalFundingTransactions: ["captain"],
  listCurrentActorNotifications: ["customer", "captain"],
  markCurrentActorNotificationRead: ["customer", "captain"],
} as const satisfies Record<string, readonly IdentityRole[]>;
export type BrowserOwnerOperation = keyof typeof browserOwnerOperations;
export function browserOwnerOperationAdmits(value: unknown, role: BrowserIdentityRole): boolean {
  if (typeof value !== "string" || !Object.hasOwn(browserOwnerOperations, value)) return false;
  const allowed: readonly string[] = browserOwnerOperations[value as BrowserOwnerOperation];
  return allowed.includes(role);
}

export type BrowserIdentityRole = IdentityRole;
type RequestScope = Readonly<{
  signal: AbortSignal;
  caller: AbortSignal | undefined;
  mutation: boolean;
  expires: number;
}>;

const credential = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export function isIdentityCredential(value: unknown): value is string {
  return typeof value === "string" && value.length === 43 && credential.test(value);
}
/** Canonical Identity-issued 68-byte browser owner grant wire identity.
 * Format admission is not authorization; owner resolution remains mandatory. */
export function isIdentityOwnerGrant(value: unknown): value is string {
  return typeof value === "string" && value.length === 91 && /^[A-Za-z0-9_-]{90}[AEIMQUYcgkosw048]$/.test(value);
}
const responseByteLimit = 16_384;
const responseBodyBudget = 5_000;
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
function confirmedOwnerError(path: string, method: Method, status: number, value: unknown, contextBound: boolean): string | undefined {
  const operation = refusalOperation(path, method);
  const failure = record(value);
  if (!operation || operation === "getIdentityDevelopmentHealth" ||
      !failure || !exactKeys(failure, ["error"]) || typeof failure.error !== "string") return undefined;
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

function exactIsolatedHttpOrigin(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw);
    return raw === parsed.origin && parsed.protocol === "http:" && Number(parsed.port) > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** The isolated phone browser topology uses distinct role and owner hosts.
 * These origins never admit native credential storage or bearer transport.
 */
export function isolatedRoleBrowserOrigins(
  rawBrowser: unknown, rawIdentity: unknown,
): Readonly<{ browser: string; identity: string }> | null {
  const browser = exactIsolatedHttpOrigin(rawBrowser);
  const identity = exactIsolatedHttpOrigin(rawIdentity);
  if (!browser || !identity ||
      !["customer.bthwani.localhost", "merchant.bthwani.localhost", "captain.bthwani.localhost"].includes(browser.hostname) ||
      identity.hostname !== "identity.bthwani.localhost" || browser.port === identity.port) return null;
  return { browser: browser.origin, identity: identity.origin };
}

function endpoint(origin: string, path: string, method: Method, bearer: string | null): URL {
  if (typeof origin !== "string") {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_INVALID");
  }
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_INVALID");
  }

  // Admit the configured origin as written, not a normalized alias.
  const localHttp = base.protocol === "http:" &&
    ["localhost", "127.0.0.1", "10.0.2.2"].includes(base.hostname);
  // The role-host transition is admitted only for the already contracted
  // anonymous challenge. Never expose native proof verification or a bearer
  // to the new browser origin through this transport.
  const anonymousBrowserChallenge = method === "POST" && bearer === null &&
    path === identityOperations.issueCustomerPhoneChallenge.path &&
    isolatedRoleBrowserOrigins(globalThis.location?.origin, origin) !== null;
  const reservedBrowserHost = base.hostname === "identity.bthwani.localhost";
  if (base.port === "0" || (reservedBrowserHost && !anonymousBrowserChallenge) ||
      !(base.protocol === "https:" || localHttp || anonymousBrowserChallenge) ||
      (origin !== base.origin && origin !== base.origin + "/")) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }

  // Generated Identity operations and validated permission identifiers use
  // literal ASCII segments only. No query, fragment or encoded route alias.
  if (typeof path !== "string" || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path)) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }
  const target = new URL(path, base);
  if (target.href !== base.origin + path) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }
  return target;
}

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function exactKeys(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

/** Identity Go emits RFC3339 timestamps with at most nanosecond precision.
 * Validate the local calendar before conversion: Date.parse normalizes
 * impossible days and 24:00 instead of rejecting them.
 */
export function sessionExpiryMilliseconds(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || match[0] !== value) return null;
  const [, wall = "", fraction = "", zone = ""] = match;
  const local = Date.parse(wall + "Z");
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== wall) return null;
  const instant = Date.parse(wall + zone);
  if (!Number.isFinite(instant)) return null;
  // Browser clocks compare milliseconds; truncate rather than extending expiry.
  return instant + Number(fraction.padEnd(3, "0").slice(0, 3));
}

/** A browser visit must not regain expired Identity authority when the
 * wall clock moves backwards. Project elapsed monotonic time onto the most
 * recent nondecreasing wall-time anchor. A forward wall correction tightens
 * the bound; an invalid monotonic clock fails closed for this visit.
 * This is a client-side deadline, not a substitute for owner verification. */
export function createIdentityExpiryClock(): () => number {
  let anchorWall = Date.now();
  let anchorMonotonic = performance.now();
  let latest = anchorMonotonic;
  return () => {
    const wall = Date.now(), monotonic = performance.now();
    if (!Number.isFinite(anchorWall) || !Number.isFinite(anchorMonotonic) ||
        !Number.isFinite(wall) || !Number.isFinite(monotonic) || monotonic < latest) {
      anchorWall = Infinity;
      return Infinity;
    }
    latest = monotonic;
    const estimated = anchorWall + (monotonic - anchorMonotonic);
    if (wall > estimated) {
      anchorWall = wall;
      anchorMonotonic = monotonic;
      return wall;
    }
    return estimated;
  };
}

export function validSessionExpiry(value: unknown): value is string {
  const expiry = sessionExpiryMilliseconds(value);
  return expiry !== null && expiry > Date.now();
}

export function isIdentityActorId(value: unknown): value is string {
  // Match the owner's UTF-8 byte domain without depending on native/web
  // availability of TextEncoder or replacing malformed UTF-16 input.
  if (typeof value !== "string" || !value || value.length > 128 ||
      /^\p{White_Space}|\p{White_Space}$/u.test(value) ||
      /[\p{Cc}\p{Cs}]/u.test(value)) return false;
  let bytes = 0;
  for (const scalar of value) {
    const code = scalar.charCodeAt(0);
    bytes += scalar.length === 2 ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes > 128) return false;
  }
  return true;
}

export function sessionFrom(value: unknown): VerifiedIdentitySession {
  const session = record(value);
  if (!session || !exactKeys(session, ["actorId", "role", "sessionExpiresAt"]) ||
      !isIdentityActorId(session.actorId) || typeof session.role !== "string" ||
      !["customer", "merchant", "captain", "operator"].includes(session.role) ||
      !validSessionExpiry(session.sessionExpiresAt)) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  return session as unknown as VerifiedIdentitySession;
}

export function issuedSessionFrom(value: unknown): IssuedRoleSession {
  const session = record(value);
  if (!session || !exactKeys(session, ["accessToken", "sessionExpiresAt"]) ||
      !isIdentityCredential(session.accessToken) ||
      !validSessionExpiry(session.sessionExpiresAt)) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  return session as unknown as IssuedRoleSession;
}

function requestBudget(method: Method, path: string, cleanup: boolean): number {
  const operations = identityOperations;
  if (method === "DELETE" && path === operations.revokePersistentIdentitySession.path) {
    return cleanup ? 2_000 : 5_000;
  }
  if ((method === "GET" && path === operations.getVerifiedIdentitySession.path) ||
      (method === "POST" && path === operations.establishPersistentIdentitySession.path)) return 5_000;
  return 10_000;
}

function interrupted(scope: RequestScope): IdentityClientError {
  return new IdentityClientError(0, scope.mutation ? "OPERATION_RESULT_UNKNOWN" :
    scope.caller?.aborted ? "OWNER_RESPONSE_STALE" : "OWNER_NETWORK_UNAVAILABLE");
}

function invalidReply(scope: RequestScope): IdentityClientError {
  return new IdentityClientError(502, scope.mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
}

// The complete owner exchange has one monotonic lifetime. The timer wakes
// stalled IO; a queued timer alone cannot establish that a receipt is current.
function current(scope: RequestScope): boolean {
  return !scope.signal.aborted && !scope.caller?.aborted && performance.now() < scope.expires;
}

function assertCurrent(scope: RequestScope): void {
  if (!current(scope)) throw interrupted(scope);
}

async function receive(
  reply: Response, representation: Representation, scope: RequestScope,
  bearerRefusal: boolean,
): Promise<unknown> {
  return readBoundedBody(reply, {
    mode: representation, maxBytes: representation === "empty" ? 0 : responseByteLimit,
    timeoutMs: responseBodyBudget, expiresAt: scope.expires, signal: scope.signal,
    allowEncoded: true, boundEncoded: true, canonicalEmptyLength: true, allowEmptyChunks: true,
    admitHeaders(headers) {
      // The original contract defines an exact challenge on authenticated
      // 401 replies. Anonymous proof verification has its own error contract.
      if (headers.get("Cache-Control")?.toLowerCase() !== "no-store" ||
          (bearerRefusal && headers.get("WWW-Authenticate") !== 'Bearer realm="identity"')) {
        throw new Error("Invalid owner representation");
      }
    },
  }, bytes => representation === "empty" ? undefined : parseJSONDocument(decodeHTTPText(bytes), "integer"));
}

async function dispatch(
  target: URL, method: Method, bearer: string | null, payload: BrowserPayload | undefined, scope: RequestScope,
  sessionContext?: string, browser = false, grantOperation?: BrowserOwnerOperation,
): Promise<Response> {
  assertCurrent(scope);
  let stop: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(interrupted(scope));
    scope.signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(async () => {
      assertCurrent(scope);
      // Expo's installed native global uses expo/fetch; explicit request
      // metadata also reaches transports which do not implement Request.cache.
      const response = await fetch(target.toString(), {
        method, signal: scope.signal, redirect: "error", credentials: browser ? "include" : "omit", cache: "no-store",
        ...(browser ? { mode: "cors" as const } : {}),
        headers: {
          Accept: "application/json", "Cache-Control": "no-store",
          ...(browser ? { "X-Bthwani-Session": "1" } : {}),
          ...(bearer === null ? {} : { Authorization: "Bearer " + bearer }),
          ...(sessionContext === undefined ? {} : { "X-Session-Context": sessionContext }),
          ...(grantOperation === undefined ? {} : { "X-Bthwani-Owner-Operation": grantOperation }),
          ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      if (!current(scope)) {
        discardResponse(response);
        throw interrupted(scope);
      }
      return response;
    }), stopped]);
  } catch {
    throw interrupted(scope);
  } finally {
    if (stop) scope.signal.removeEventListener("abort", stop);
  }
}

async function admit(reply: Response, expectedStatus: number, scope: RequestScope, path: string, method: Method, authenticated: boolean, contextBound: boolean): Promise<unknown> {
  if (!current(scope)) {
    discardResponse(reply);
    throw interrupted(scope);
  }
  const status = reply.status;
  if (status === expectedStatus) {
    try {
      const data = await receive(reply, expectedStatus === 204 ? "empty" : "json", scope, false);
      assertCurrent(scope);
      return data;
    } catch {
      throw current(scope) ? invalidReply(scope) : interrupted(scope);
    }
  }
  if (reply.ok) {
    discardResponse(reply);
    assertCurrent(scope);
    throw invalidReply(scope);
  }
  let code: string | undefined;
  try {
    code = confirmedOwnerError(path, method, status, await receive(reply, "json", scope, authenticated && status === 401), contextBound);
  } catch { /* An unavailable representation cannot establish a refusal. */ }
  assertCurrent(scope);
  // A failed owner command may already have committed. No error payload can
  // turn a server failure into confirmed rejection or authorize replay.
  if (scope.mutation && status >= 500) {
    throw new IdentityClientError(status, "OPERATION_RESULT_UNKNOWN");
  }
  if (code !== undefined) throw new IdentityClientError(status, code, reply.headers.get("Retry-After"));
  if (status >= 500) throw new IdentityClientError(503, "OWNER_REQUEST_FAILED");
  throw invalidReply(scope);
}

export async function ownerRequest(
  baseUrl: string, path: string, bearer: string | null,
  method: Method, expectedStatus: number, caller?: AbortSignal,
  payload?: Payload, cleanup = false, sessionContext?: string,
): Promise<unknown> {
  if (bearer !== null && !isIdentityCredential(bearer)) {
    throw new IdentityClientError(401, "UNAUTHORIZED");
  }
  if (sessionContext !== undefined && (path !== identityOperations.revokePersistentIdentitySession.path || (method !== "DELETE" && method !== "POST"))) {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  if (typeof path === "string" && path.startsWith("/v1/browser/")) throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  return exchange(endpoint(baseUrl, path, method, bearer), path, bearer, method, expectedStatus, caller, payload, cleanup, sessionContext);
}

export function browserRoleOrigin(baseUrl: string, role: BrowserIdentityRole): string | null {
  // Preserve the original Operator relying-party origin. This SDK boundary
  // cannot issue a session; Identity must independently admit its cookies.
  if (role === "operator") {
    if (globalThis.location?.origin !== "http://localhost:13000") return null;
    const owner = exactIsolatedHttpOrigin(baseUrl);
    return owner?.hostname === "identity.bthwani.localhost" && owner.port !== "13000" ? owner.origin : null;
  }
  if (role !== "customer" && role !== "merchant" && role !== "captain") return null;
  const origins = isolatedRoleBrowserOrigins(globalThis.location?.origin, baseUrl);
  return origins && new URL(origins.browser).hostname === role + ".bthwani.localhost" ? origins.identity : null;
}

/** Cookie transport selects only the generated browser operations on the
 * exact current role host. Native ownerRequest cannot select this transport.
 */
export function isOperatorActorId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

type BrowserPermissionTarget = Readonly<{ actorId: string; permission?: IdentityOperatorPermission }>;

export function browserSessionOwnerRequest(
  baseUrl: string, role: BrowserIdentityRole, operation: BrowserOperation, caller?: AbortSignal,
  payload?: BrowserPayload, sessionContext?: string, grantOperation?: BrowserOwnerOperation,
  permissionTarget?: BrowserPermissionTarget,
): Promise<unknown> {
  const origin = browserRoleOrigin(baseUrl, role);
  if (origin === null) throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  const enrollment = operation === "beginBrowserOperatorBootstrap" || operation === "finishBrowserOperatorBootstrap" || operation === "beginBrowserOperatorRecovery" || operation === "finishBrowserOperatorRecovery";
  if (!enrollment && operation !== "getBrowserOperatorAccess" && operation !== "getBrowserSession" && operation !== "verifyBrowserPhoneSession" &&
      operation !== "renewBrowserSession" && operation !== "revokeBrowserSession" &&
      operation !== "issueBrowserOwnerGrant" && operation !== "beginBrowserOperatorPasskey" && operation !== "finishBrowserOperatorPasskey" &&
      operation !== "reviewBrowserOriginalOperatorPermissions" && operation !== "manageBrowserOriginalOperatorPermission") {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  const passkey = operation === "beginBrowserOperatorPasskey" || operation === "finishBrowserOperatorPasskey";
  const permissionChange = operation === "manageBrowserOriginalOperatorPermission";
  const permissionAdmin = permissionChange || operation === "reviewBrowserOriginalOperatorPermissions";
  const operatorAccess = operation === "getBrowserOperatorAccess" || permissionAdmin;
  const familyRequired = operatorAccess || operation === "issueBrowserOwnerGrant";
  if ((operatorAccess && role !== "operator") || (familyRequired && sessionContext === undefined) ||
      ((passkey || enrollment) && role !== "operator") || (role === "operator" && operation === "verifyBrowserPhoneSession") ||
      (payload !== undefined) !== (enrollment || permissionChange || operation === "verifyBrowserPhoneSession" || operation === "finishBrowserOperatorPasskey") ||
      (sessionContext !== undefined && !familyRequired && operation !== "renewBrowserSession" && operation !== "revokeBrowserSession") ||
      (operation === "issueBrowserOwnerGrant" && !browserOwnerOperationAdmits(grantOperation, role)) ||
      (grantOperation !== undefined && operation !== "issueBrowserOwnerGrant") ||
      (permissionTarget !== undefined) !== permissionAdmin) throw new IdentityClientError(400, "INVALID_REQUEST");
  const { method, path: template } = identityOperations[operation];
  let path: string = template;
  if (permissionAdmin) {
    if (!permissionTarget || !isOperatorActorId(permissionTarget.actorId) ||
        (permissionChange ? !identityOperatorPermissions.some(value => value === permissionTarget.permission) : permissionTarget.permission !== undefined)) {
      throw new IdentityClientError(400, "INVALID_REQUEST");
    }
    path = template.replace("{actorId}", permissionTarget.actorId);
    if (permissionChange && permissionTarget.permission !== undefined) path = path.replace("{permission}", permissionTarget.permission);
  }
  return exchange(new URL(path, origin), path, null, method, operation === "revokeBrowserSession" ? 204 : operation === "finishBrowserOperatorBootstrap" ? 201 : 200,
    caller, payload, false, sessionContext, true, grantOperation);
}

async function exchange(
  target: URL, path: string, bearer: string | null, method: Method, expectedStatus: number, caller?: AbortSignal,
  payload?: BrowserPayload, cleanup = false, sessionContext?: string, browser = false, grantOperation?: BrowserOwnerOperation,
): Promise<unknown> {
  const lifetime = new AbortController();
  const budget = requestBudget(method, path, cleanup);
  const scope: RequestScope = {
    signal: lifetime.signal, caller, mutation: method !== "GET", expires: performance.now() + budget,
  };
  const stop = () => lifetime.abort();
  caller?.addEventListener("abort", stop, { once: true });
  if (caller?.aborted) stop();
  const deadline = setTimeout(stop, budget);
  try {
    const value = await admit(await dispatch(target, method, bearer, payload, scope, sessionContext, browser, grantOperation), expectedStatus, scope, path, method, bearer !== null, sessionContext !== undefined);
    assertCurrent(scope);
    return value;
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", stop);
    if (!current(scope) && !lifetime.signal.aborted) stop();
  }
}

import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, createBrowserIdentitySession, IdentityClientError, identitySessionClock, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential, isIdentityOwnerGrant, parseBrowserIdentitySession } from "@bthwani/identity";
import { dshBrowserGrantRoles, dshOperations } from "./generated/dsh-operations.ts";
/** Shared authenticated DSH transport for fixed owner-authored routes. */
import { browserDshOriginAdmitted, endpoint } from "./owner-endpoint.ts";
import { DshPublicError } from "./owner-error.ts";
import { consumeOwnerResponse, fetchOwnerHeaders, readBoundedOwnerJSON } from "./owner-response.ts";
import { isDshOperationId, isPublicId } from "./wire-values.ts";

const defaultTextLimit = 32 * 1024;
type OwnerMethod = "GET" | "PATCH" | "POST" | "PUT";
type Operation = keyof typeof dshOperations;
type FailurePolicy = Readonly<{ field: "code" | "error"; statuses: Readonly<Record<number, readonly string[]>>; failureByteLimit?: number; creationReplay?: true; readOnlyPost?: true; readUnavailable?: true }>;

const storeCommon = {
  401: ["UNAUTHENTICATED"],
  403: ["STORE_OPERATION_FORBIDDEN"],
  500: ["OWNER_UNAVAILABLE"],
  503: ["IDENTITY_OWNER_UNAVAILABLE", "STORE_OWNER_UNAVAILABLE", "OPERATIONAL_POLICY_UNAVAILABLE", "OPERATION_RESULT_UNKNOWN"],
} as const;
const storeRead: FailurePolicy = { field: "code", statuses: { ...storeCommon, 400: ["INVALID_OPERATIONAL_CHANGE"] } };
const cityWrite: FailurePolicy = { field: "code", statuses: { ...storeRead.statuses, 409: ["OPERATIONAL_POLICY_VERSION_CONFLICT", "IDEMPOTENCY_KEY_REUSED"] } };
const registrationRead: FailurePolicy = { field: "code", statuses: { ...storeRead.statuses, 400: ["INVALID_STORE_REGISTRATION"] } };
const catalogWrite: FailurePolicy = { field: "code", statuses: { ...storeRead.statuses, 409: ["IDEMPOTENCY_KEY_REUSED"] } };
const employeeRead: FailurePolicy = { field: "code", statuses: {
  400: ["EMPLOYEE_QUERY_INVALID"], 401: ["UNAUTHENTICATED"], 403: ["EMPLOYEE_SCOPE_FORBIDDEN"],
  503: ["EMPLOYEE_OWNER_UNAVAILABLE", "IDENTITY_OWNER_UNAVAILABLE"],
} };
const employeeDetail: FailurePolicy = { field: "code", statuses: { ...employeeRead.statuses, 404: ["EMPLOYEE_NOT_FOUND"] } };
const employeeWrite: FailurePolicy = { field: "code", statuses: {
  ...employeeRead.statuses, 400: ["EMPLOYEE_REGISTRATION_INVALID"], 409: ["EMPLOYEE_OPERATION_REUSED"],
} };
const employeeProfileWrite: FailurePolicy = { field: "code", statuses: {
  ...employeeDetail.statuses, 400: ["EMPLOYEE_PROFILE_INVALID", "EMPLOYEE_QUERY_INVALID"], 409: ["EMPLOYEE_PROFILE_CONFLICT"],
} };
const customerRead = { field: "error", statuses: {
  400: ["INVALID_REQUEST"], 401: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE"], 403: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
  503: ["OWNER_UNAVAILABLE", "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
} } satisfies FailurePolicy;
const customerWrite = { field: "error", statuses: {
  ...customerRead.statuses,
  401: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE", "UNAUTHORIZED"],
  403: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE", "UNAUTHORIZED"],
  503: ["OWNER_UNAVAILABLE", "UNAUTHORIZED_OR_OWNER_UNAVAILABLE", "OPERATION_RESULT_UNKNOWN"],
} } satisfies FailurePolicy;
const merchandiseConflict = ["CART_VERSION_CONFLICT", "CART_EMPTY_OR_TOO_LARGE", "CART_LINE_UNAVAILABLE", "MERCHANDISE_AMOUNT_OUT_OF_RANGE"] as const;
const cartRead: FailurePolicy = { ...customerRead, failureByteLimit: 4096 };
const orderRead: FailurePolicy = { field: "error", statuses: {
  400: ["INVALID_REQUEST"], 401: ["UNAUTHORIZED"], 403: ["FORBIDDEN"], 404: ["NOT_FOUND"],
  405: ["METHOD_NOT_ALLOWED"], 503: ["OWNER_UNAVAILABLE"],
} };
const captainRead: FailurePolicy = { field: "error", statuses: {
  400: ["INVALID_REQUEST"], 401: ["UNAUTHORIZED"], 403: ["FORBIDDEN"], 503: ["OWNER_UNAVAILABLE"],
} };
const captainDetail: FailurePolicy = { field: "error", statuses: { ...captainRead.statuses, 404: ["NOT_FOUND"] } };
const captainSelfStanding: FailurePolicy = { field: "error", failureByteLimit: 4096, statuses: {
  401: ["UNAUTHORIZED"], 403: ["FORBIDDEN", "CAPTAIN_NOT_ELIGIBLE"], 503: ["OWNER_UNAVAILABLE"],
} };

// The owner handlers define the permitted status/code pairs. Bind them to
// generated route identities, never to free-form text from an intermediary.
const failurePolicies = {
  getOperatorStoreFinancialStanding: { field: "code", statuses: { ...storeRead.statuses, 404: ["STORE_NOT_FOUND"] } },
  getStoreOperationalAvailability: { field: "code", statuses: { ...storeCommon, 404: ["STORE_NOT_FOUND"] } },
  updateStoreOperationalAvailability: { field: "code", statuses: { ...storeRead.statuses, 404: ["STORE_NOT_FOUND"], 409: ["STORE_AVAILABILITY_VERSION_CONFLICT", "OPERATIONAL_POLICY_VERSION_CONFLICT", "IDEMPOTENCY_KEY_REUSED"] } },
  getCityStoreOperationalPolicy: storeRead,
  listCityStoreOperationalPolicyHistory: storeRead,
  replaceCityStoreOperationalPolicy: cityWrite,
  getCityDeliveryPolicy: storeRead,
  previewCityDeliveryPolicy: { readOnlyPost: true, field: "code", statuses: { ...storeRead.statuses, 409: ["OPERATIONAL_POLICY_VERSION_CONFLICT"] } },
  replaceCityDeliveryPolicy: cityWrite,
  getCityFulfillmentPolicy: storeRead,
  replaceCityFulfillmentPolicy: cityWrite,
  getMerchantStoreRegistrationOptions: { ...registrationRead, failureByteLimit: 2048, readUnavailable: true },
  getMerchantStoreRegistrationReceipt: { ...registrationRead, failureByteLimit: 2048, readUnavailable: true,
    statuses: { ...registrationRead.statuses, 404: ["REGISTRATION_RECEIPT_NOT_FOUND"] } },
  registerMerchantStore: { ...registrationRead, failureByteLimit: 2048, creationReplay: true,
    statuses: { ...registrationRead.statuses, 403: ["STORE_OPERATION_FORBIDDEN", "STORE_REGISTRATION_CLOSED"],
      409: ["IDEMPOTENCY_KEY_REUSED", "STORE_REGISTRATION_POLICY_CHANGED"] } },
  getOperatorStoreRegistrationPolicy: registrationRead,
  listOperatorStoreRegistrationPolicyHistory: registrationRead,
  changeOperatorStoreRegistrationPolicy: { field: "code", statuses: { ...registrationRead.statuses, 409: ["OPERATIONAL_POLICY_VERSION_CONFLICT", "STORE_REGISTRATION_POLICY_CHANGED", "IDEMPOTENCY_KEY_REUSED"] } },
  listOperatorCatalogVerticals: storeRead,
  changeOperatorCatalogVertical: { field: "code", statuses: { ...storeRead.statuses, 409: ["CATALOG_VERTICAL_CONFLICT", "IDEMPOTENCY_KEY_REUSED"] } },
  listOperatorCatalogCategories: { field: "code", statuses: { ...storeRead.statuses, 404: ["STORE_NOT_FOUND"] } },
  listOperatorSharedCatalogProducts: { field: "code", statuses: { ...storeRead.statuses, 404: ["CATALOG_VERTICAL_NOT_FOUND"] } },
  createOperatorSharedCatalogDraft: { field: "code", statuses: { ...storeRead.statuses, 409: ["CATALOG_VERTICAL_UNAVAILABLE", "IDEMPOTENCY_KEY_REUSED"] } },
  changeOperatorCatalogCategory: { field: "code", statuses: { ...storeRead.statuses, 404: ["STORE_NOT_FOUND"], 409: ["CATALOG_CATEGORY_CONFLICT", "IDEMPOTENCY_KEY_REUSED"] } },
  listOperatorStorePublicationReview: storeRead,
  listCurrentMerchantStores: { field: "code", statuses: {
    401: ["UNAUTHENTICATED"], 403: ["STORE_OPERATION_FORBIDDEN"],
    503: ["IDENTITY_OWNER_UNAVAILABLE", "STORE_OWNER_UNAVAILABLE"],
  } },
  listCurrentMerchantStoreCatalog: storeRead,
  listCurrentMerchantSharedVariants: storeRead,
  attachCurrentMerchantSharedVariant: { ...catalogWrite, creationReplay: true,
    statuses: { ...catalogWrite.statuses, 409: ["SHARED_VARIANT_UNAVAILABLE", "SHARED_OFFER_EXISTS", "IDEMPOTENCY_KEY_REUSED"] } },
  createCurrentMerchantCatalogDraft: { ...catalogWrite, creationReplay: true },
  updateCurrentMerchantCatalogDraft: { field: "code", statuses: { ...catalogWrite.statuses, 409: ["CATALOG_DRAFT_VERSION_CONFLICT", "IDEMPOTENCY_KEY_REUSED"] } },
  readCurrentMerchantCatalogDraftHistory: storeRead,
  readCurrentMerchantInventorySummary: storeRead,
  readMerchantCatalogImport: { field: "code", statuses: { ...storeRead.statuses, 404: ["STORE_NOT_FOUND"], 409: ["IDEMPOTENCY_KEY_REUSED"] } },
  startMerchantCatalogImport: { field: "code", statuses: { ...catalogWrite.statuses, 404: ["STORE_NOT_FOUND"] } },
  advanceMerchantCatalogImport: { field: "code", statuses: { ...catalogWrite.statuses, 404: ["STORE_NOT_FOUND"] } },
  getMerchantStoreProfile: { field: "code", statuses: { ...storeRead.statuses, 400: ["INVALID_STORE_PROFILE"] } },
  changeMerchantStoreProfile: { field: "code", statuses: { ...storeRead.statuses, 400: ["INVALID_STORE_PROFILE"], 403: ["STORE_OPERATION_FORBIDDEN", "STORE_PROFILE_PUBLISHED"], 409: ["STORE_PROFILE_VERSION_CONFLICT", "IDEMPOTENCY_KEY_REUSED"] } },
  listCompanyEmployees: employeeRead,
  getCompanyEmployee: employeeDetail,
  getCompanyEmployeeRegistrationAudit: employeeDetail,
  registerCompanyEmployee: employeeWrite,
  changeCompanyEmployeeProfile: employeeProfileWrite,
  listCompanyEmployeeProfileChanges: employeeDetail,
  changeMerchantEmployeeProfile: employeeProfileWrite,
  listMerchantEmployeeProfileChanges: employeeDetail,
  listMerchantEmployees: employeeRead,
  getMerchantEmployee: employeeDetail,
  getMerchantEmployeeRegistrationAudit: employeeDetail,
  registerMerchantEmployee: employeeWrite,
  listCurrentCustomerAddresses: customerRead,
  getCurrentCustomerAddress: { field: "error", statuses: { ...customerRead.statuses, 404: ["ADDRESS_NOT_FOUND"] } },
  saveCurrentCustomerAddress: { ...customerWrite, statuses: { ...customerWrite.statuses, 404: ["CITY_UNAVAILABLE"], 409: ["ADDRESS_VERSION_CONFLICT"] } },
  evaluateCurrentCustomerDeliveryAddress: customerRead,
  listCurrentCustomerCarts: customerRead,
  listCurrentCustomerOrders: orderRead,
  listCurrentMerchantStoreOrders: orderRead,
  readOrderPreparation: orderRead,
  getCurrentCustomerCart: cartRead,
  replaceCurrentCustomerCart: { ...customerWrite, failureByteLimit: 4096, statuses: { ...customerWrite.statuses, 404: ["STORE_OR_OFFER_NOT_AVAILABLE"], 409: ["CART_VERSION_OR_OPERATION_CONFLICT"] } },
  estimateCurrentCustomerCartMerchandise: { ...cartRead, statuses: { ...cartRead.statuses, 409: merchandiseConflict } },
  reviewCurrentCustomerCheckout: { readOnlyPost: true, field: "error", statuses: { ...customerRead.statuses, 409: [...merchandiseConflict, "SALES_CHANNEL_NOT_ELIGIBLE", "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE", "ADDRESS_VERSION_CONFLICT"] } },
  recordCurrentCustomerCheckoutIntent: { ...customerRead, statuses: { ...customerRead.statuses, 503: customerWrite.statuses[503],
    409: [...merchandiseConflict, "SALES_CHANNEL_NOT_ELIGIBLE", "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE", "ADDRESS_VERSION_CONFLICT", "ADDRESS_UNSERVICEABLE", "CHECKOUT_INTENT_CONFLICT"] } },
  recordCurrentCustomerCheckoutComposition: { ...customerRead, statuses: { ...customerRead.statuses, 503: customerWrite.statuses[503], 409: ["CHECKOUT_COMPOSITION_CONFLICT"] } },
  readCurrentCustomerCheckoutComposition: { ...customerRead, statuses: { ...customerRead.statuses, 404: ["CHECKOUT_COMPOSITION_NOT_FOUND"] } },
  listCurrentCustomerCheckoutIntents: customerRead,
  readCurrentCustomerCheckoutIntent: { ...customerRead, statuses: { ...customerRead.statuses, 404: ["CHECKOUT_INTENT_NOT_FOUND"] } },
  listCurrentCustomerFavoriteStores: customerRead,
  getCurrentCustomerFavoriteStore: customerRead,
  setCurrentCustomerFavoriteStore: { field: "error", statuses: { ...customerRead.statuses, 404: ["STORE_UNAVAILABLE"], 503: customerWrite.statuses[503] } },
  listCurrentActorNotifications: captainRead,
  markCurrentActorNotificationRead: { field: "error", statuses: { ...captainDetail.statuses, 503: ["OWNER_UNAVAILABLE", "OPERATION_RESULT_UNKNOWN"] } },
  getCurrentCaptainStanding: captainSelfStanding,
  getCurrentCustomerCaptainEligibility: captainSelfStanding,
  getCurrentCustomerCaptainApplication: { ...captainSelfStanding, statuses: { ...captainSelfStanding.statuses, 404: ["NOT_FOUND"] } },
  applyCurrentCustomerForCaptainStanding: { ...captainSelfStanding, statuses: { ...captainSelfStanding.statuses, 400: ["INVALID_REQUEST"] } },
  listOperatorCaptainStandings: captainRead,
  getOperatorCaptainStanding: captainDetail,
  changeCaptainStandingByAuthorizedOperator: { field: "error", statuses: { ...captainDetail.statuses, 409: ["CAPTAIN_STANDING_VERSION_CONFLICT"] } },
  listOperatorCaptainInterest: captainRead,
  markOperatorCaptainInterestContacted: captainDetail,
} satisfies Partial<Record<Operation, FailurePolicy>>;

// The same owner-authored operation registry admits the outbound request
// and interprets its rejection. Unknown paths/methods must never carry a
// bearer, even when an otherwise trusted origin is configured.
function admitPrivateOperation(url: URL, method: OwnerMethod): { name: Operation; policy: FailurePolicy } {
  const segments = url.pathname.split("/");
  for (const [name, policy] of Object.entries(failurePolicies) as [Operation, FailurePolicy][]) {
    const operation = dshOperations[name];
    if (operation.method !== method) continue;
    const template = operation.path.split("/");
    if (template.length === segments.length && template.every((part, index) =>
      part === "{operationID}" || part === "{runID}" ? isDshOperationId(segments[index]) :
        part.startsWith("{") ? Boolean(segments[index]) : part === segments[index])) return { name, policy };
  }
  throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
}

async function readFailure(response: Response, policy: FailurePolicy, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const body = await readBoundedOwnerJSON(response, policy.failureByteLimit ?? defaultTextLimit, policy.failureByteLimit, signal, "private-json");
    if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !Object.hasOwn(body, policy.field)) return undefined;
    const code = (body as Record<string, unknown>)[policy.field];
    return typeof code === "string" && policy.statuses[response.status]?.includes(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

export async function privateOwnerRequest(
  baseUrl: string, path: string, bearer: string, method: OwnerMethod,
  change?: unknown, signal?: AbortSignal, acceptedStatuses: readonly number[] = [200],
  responseByteLimit?: number,
): Promise<unknown> {
  if (!isIdentityCredential(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  return exchangePrivateOwner(endpoint(baseUrl, path), bearer, method, change, signal, acceptedStatuses, responseByteLimit);
}

type BrowserOperation = Extract<Parameters<ReturnType<typeof createBrowserIdentitySession>["authorizeOwner"]>[2], keyof typeof failurePolicies>;
type BrowserRole = Parameters<typeof createBrowserIdentitySession>[1];

/** One browser DSH grant and settlement lifecycle, shared by every SDK
 * projection and command. Capture the initiating family and wall/monotonic
 * expiry once. Presentation callbacks are not authority: revalidate before
 * and after them, and after the owner response and Identity observation.
 * A dispatched command with an unproved outcome remains unknown. */
export function createBrowserDshAccess(identityOrigin: string, origin: string, input: BrowserIdentitySession, roles: readonly BrowserRole[]) {
  const denied = () => new DshPublicError(401, "UNAUTHENTICATED");
  const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
  const unknown = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
  let session: BrowserIdentitySession;
  try { session = parseBrowserIdentitySession(input); }
  catch { throw denied(); }
  const { actorId, role, familyId, sessionExpiresAt } = session;
  if (!roles.includes(role)) throw denied();
  const expectedRole = role;
  const family = Object.freeze({ actorId, familyId });
  const initialExpiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const expiryNow = identitySessionClock(session);
  const identity = createBrowserIdentitySession(identityOrigin, expectedRole, session);

  async function execute<T>(signal: AbortSignal, operation: BrowserOperation, path: string, change: unknown,
    parse: (value: unknown) => T, limit?: number, dispatch: () => void = () => {}): Promise<{ value: T; expiresAt: number }> {
    const method = dshOperations[operation].method;
    const policy: FailurePolicy = failurePolicies[operation];
    if (method !== "GET" && method !== "PUT" && method !== "POST" && method !== "PATCH") throw new DshPublicError(400, "INVALID_REQUEST");
    const mutation = method !== "GET" && !policy.readOnlyPost;
    let grantExpiry: number | undefined;
    function current(observedExpiry?: number): number {
      signal.throwIfAborted();
      const now = expiryNow();
      if (initialExpiry === null || !Number.isFinite(now) || initialExpiry <= now) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
      if (observedExpiry !== undefined && observedExpiry <= now) throw new IdentityClientError(401, "UNAUTHORIZED");
      if (!identity.configured() || !browserDshOriginAdmitted(origin)) throw unavailable();
      if (grantExpiry !== undefined && grantExpiry <= now) throw unavailable();
      return observedExpiry === undefined ? initialExpiry : Math.min(initialExpiry, observedExpiry);
    }
    current();
    const requested = new URL(path, origin);
    if (requested.origin !== origin || path !== requested.pathname + requested.search ||
      admitPrivateOperation(requested, method).name !== operation ||
      !Object.hasOwn(dshBrowserGrantRoles, operation) ||
      !(dshBrowserGrantRoles[operation as keyof typeof dshBrowserGrantRoles] as readonly string[]).includes(expectedRole)) {
      throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
    }
    const authorization = await identity.authorizeOwner(signal, family, operation);
    grantExpiry = authorization.expiresAt;
    current();
    let sent = false;
    let result: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      const value = parse(await browserOwnerRequest(origin, path, authorization.grant, method, change, signal, limit, () => {
        if (sent) throw unavailable();
        current();
        dispatch();
        current();
        sent = true;
      }));
      result = { ok: true, value };
    } catch (error) { result = { ok: false, error }; }
    if (!sent) {
      if (!result.ok) throw result.error;
      throw unavailable();
    }
    let expiresAt: number;
    try {
      current();
      const after = await identity.observe(signal, family);
      current();
      if (!after.enabled) throw unavailable();
      if (!after.session || after.renewalRequired) throw new IdentityClientError(401, "UNAUTHORIZED");
      const observedExpiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
      if (observedExpiry === null) throw unavailable();
      expiresAt = current(observedExpiry);
    } catch (error) {
      if (mutation) throw unknown();
      throw error;
    }
    if (!result.ok) {
      const failure = result.error;
      const definitive = failure instanceof DshPublicError && [400, 401, 403, 404, 409].includes(failure.status);
      if (mutation && !definitive) throw unknown();
      // Preserve the exact settled refusal with the same expiry as a success.
      // No caller can extend this evidence by observing a later session.
      if (definitive) throw new DshPublicError(failure.status, failure.code, expiresAt);
      throw failure;
    }
    return { value: result.value, expiresAt };
  }
  return Object.freeze({ session, execute });
}

export function browserOwnerRequest(origin: string, path: string, grant: string, method: OwnerMethod,
  change: unknown, signal: AbortSignal | undefined, responseByteLimit: number | undefined, dispatch?: () => void): Promise<unknown> {
  const here = globalThis.location?.origin;
  if ((here !== "http://localhost:13000" &&
      !/^http:\/\/(customer|captain|merchant)\.bthwani\.localhost:[1-9][0-9]{0,4}$/.test(here ?? "")) ||
      !browserDshOriginAdmitted(origin)) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  const url = new URL(path, origin);
  if (path !== url.pathname + url.search || url.origin !== origin || url.hash) throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  const operationTail = isDshOperationId(url.pathname.split("/").at(-1));
  const cart = /^http:\/\/customer\.bthwani\.localhost:/.test(here ?? "") && (
    (url.pathname === dshOperations.listCurrentCustomerCarts.path && method === "GET" && change === undefined &&
      (url.search === "" || /^\?after=[a-z0-9-]+$/.test(url.search))) ||
    (/^\/v1\/carts\/[a-z0-9-]+$/.test(url.pathname) && url.search === "" &&
      ((method === "GET" && change === undefined) || (method === "PUT" && change !== undefined))) ||
    (/^\/v1\/carts\/[a-z0-9-]+\/merchandise-estimate$/.test(url.pathname) &&
      method === "GET" && change === undefined && /^\?expectedVersion=(?:0|[1-9][0-9]*)$/.test(url.search)) ||
    (/^\/v1\/carts\/[a-z0-9-]+\/checkout-intents$/.test(url.pathname) && method === "GET" && change === undefined &&
      (url.search === "" || (url.search.startsWith("?after=") && isDshOperationId(url.search.slice(7))))) ||
    ((operationTail && /^\/v1\/carts\/[a-z0-9-]+\/checkout-intents\/[^/]+$/.test(url.pathname)) && url.search === "" &&
      ((method === "GET" && change === undefined) || (method === "POST" && change !== undefined)))
  );
  const customerCommerce = /^http:\/\/customer\.bthwani\.localhost:/.test(here ?? "") && (
    (url.pathname === "/v1/addresses" && method === "GET" && change === undefined && (url.search === "" || /^\?after=addr-[a-f0-9]{32}$/.test(url.search))) ||
    (/^\/v1\/addresses\/addr-[a-f0-9]{32}$/.test(url.pathname) && url.search === "" && ((method === "GET" && change === undefined) || (method === "PUT" && change !== undefined))) ||
    (/^\/v1\/carts\/[a-z0-9-]+\/serviceability$/.test(url.pathname) && method === "GET" && change === undefined && /^\?addressId=addr-[a-f0-9]{32}$/.test(url.search)) ||
    (/^\/v1\/carts\/[a-z0-9-]+\/checkout-review$/.test(url.pathname) && method === "POST" && change !== undefined && url.search === "") ||
    ((operationTail && /^\/v1\/customers\/me\/multi-store-checkouts\/[^/]+$/.test(url.pathname)) && url.search === "" && ((method === "GET" && change === undefined) || (method === "POST" && change !== undefined))) ||
    (url.pathname === "/v1/customers/me/favorite-stores" && method === "GET" && change === undefined && (url.search === "" || /^\?after=[a-z0-9-]+$/.test(url.search))) ||
    (/^\/v1\/customers\/me\/favorite-stores\/[a-z0-9-]+$/.test(url.pathname) && url.search === "" && ((method === "GET" && change === undefined) || (method === "PUT" && change !== undefined)))
  );
  const standing = /^http:\/\/captain\.bthwani\.localhost:/.test(here ?? "") &&
    method === "GET" && url.pathname === dshOperations.getCurrentCaptainStanding.path && url.search === "" && change === undefined;
  const merchant = /^http:\/\/merchant\.bthwani\.localhost:/.test(here ?? "") && url.search === "" && (
    (method === "GET" && url.pathname === dshOperations.listCurrentMerchantStores.path && change === undefined) ||
    (method === "GET" && change === undefined && (url.pathname === dshOperations.getMerchantStoreRegistrationOptions.path ||
      (operationTail && /^\/v1\/store-registration-receipts\/[^/]+$/.test(url.pathname)))) ||
    (method === "POST" && url.pathname === dshOperations.registerMerchantStore.path && change !== undefined) ||
    (/^\/v1\/stores\/[a-z0-9-]+\/profile$/.test(url.pathname) &&
      ((method === "GET" && change === undefined) || (method === "PATCH" && change !== undefined)))
  );
  const availability = (here === "http://localhost:13000" || /^http:\/\/merchant\.bthwani\.localhost:/.test(here ?? "")) &&
    /^\/v1\/stores\/[a-z0-9-]+\/availability$/.test(url.pathname) && url.search === "" &&
    ((method === "GET" && change === undefined) || (method === "PATCH" && change !== undefined));
  const catalogQuery = (keys: readonly string[]) => {
    const seen = new Set<string>();
    for (const [key, value] of url.searchParams) {
      if (!keys.includes(key) || seen.has(key) || (key !== "q" && value === "")) return false;
      seen.add(key);
    }
    return true;
  };
  const merchantCatalog = /^http:\/\/merchant\.bthwani\.localhost:/.test(here ?? "") && (
    (/^\/v1\/stores\/[a-z0-9-]+\/catalog(?:\/shared-variants)?$/.test(url.pathname) &&
      method === "GET" && change === undefined && catalogQuery(["limit","cursor","q","status"])) ||
    (/^\/v1\/stores\/[a-z0-9-]+\/catalog(?:\/shared-offers)?$/.test(url.pathname) &&
      method === "POST" && change !== undefined && url.search === "") ||
    (/^\/v1\/stores\/[a-z0-9-]+\/catalog\/[a-z0-9-]+$/.test(url.pathname) &&
      method === "PATCH" && change !== undefined && url.search === "") ||
    (/^\/v1\/stores\/[a-z0-9-]+\/catalog\/[a-z0-9-]+\/draft-history$/.test(url.pathname) &&
      method === "GET" && change === undefined && catalogQuery(["limit","beforeVersion"])) ||
    (/^\/v1\/stores\/[a-z0-9-]+\/inventory-summary$/.test(url.pathname) &&
      method === "GET" && change === undefined && url.search === "") ||
    ((operationTail && /^\/v1\/stores\/[a-z0-9-]+\/catalog-imports\/[^/]+$/.test(url.pathname)) &&
      ((method === "GET" && change === undefined && catalogQuery(["offset"])) ||
       (url.search === "" && ((method === "PUT" && change !== undefined) || (method === "PATCH" && change === undefined)))))
  );
  const operatorCatalogRoot = "/v1/operators/verticals";
  const catalogSegments = url.pathname.split("/").slice(4);
  const catalogVertical = catalogSegments[0];
  const catalogResource = catalogSegments[1];
  const catalogCategory = catalogSegments[2];
  const catalogList = (url.search === "" ||
    (url.searchParams.size === 1 && url.search === "?after=" + url.searchParams.get("after") &&
      isPublicId(url.searchParams.get("after")))) && method === "GET" && change === undefined;
  const operatorCatalog = here === "http://localhost:13000" && (
    (url.pathname === operatorCatalogRoot && catalogList) ||
    (url.pathname.startsWith(operatorCatalogRoot + "/") && isPublicId(catalogVertical) && (
      (catalogSegments.length === 1 && method === "PUT" && change !== undefined && url.search === "") ||
      (catalogSegments.length === 2 && (catalogResource === "categories" || catalogResource === "shared-products") && catalogList) ||
      (catalogSegments.length === 2 && catalogResource === "shared-products" && method === "POST" && change !== undefined && url.search === "") ||
      (catalogSegments.length === 3 && catalogResource === "categories" && isPublicId(catalogCategory) &&
        method === "PUT" && change !== undefined && url.search === "")
    ))
  );
  // Both employer scopes use one wire admission with an exact origin and route root.
  const employeeRoot = here === "http://localhost:13000"
    ? "/v1/operators/employees"
    : /^http:\/\/merchant\.bthwani\.localhost:/.test(here ?? "") ?
      /^\/v1\/stores\/[a-z0-9-]+\/employees(?=\/|$)/.exec(url.pathname)?.[0] : undefined;
  const employeeSuffix = employeeRoot && (url.pathname === employeeRoot || url.pathname.startsWith(employeeRoot + "/"))
    ? url.pathname.slice(employeeRoot.length) : undefined;
  const employees = employeeSuffix !== undefined && (
    (employeeSuffix === "" && ((method === "GET" && change === undefined && catalogQuery(["cursor","endState"])) ||
      (method === "POST" && change !== undefined && url.search === ""))) ||
    (/^\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(employeeSuffix) &&
      url.search === "" && ((method === "GET" && change === undefined) || (method === "PATCH" && change !== undefined))) ||
    (/^\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/registration-audit$/.test(employeeSuffix) &&
      method === "GET" && change === undefined && url.search === "") ||
    (/^\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/profile-changes$/.test(employeeSuffix) &&
      method === "GET" && change === undefined && catalogQuery(["beforeVersion"]))
  );
  const interestId = /^\/v1\/operators\/captain-interest\/([1-9][0-9]{0,15})\/contact$/.exec(url.pathname)?.[1];
  const captainInterest = here === "http://localhost:13000" && (
    (url.pathname === dshOperations.listOperatorCaptainInterest.path && method === "GET" && change === undefined &&
      catalogQuery(["limit","before","city","vehicle","contacted"])) ||
    (interestId !== undefined && Number.isSafeInteger(Number(interestId)) && method === "PATCH" && change !== undefined && url.search === "")
  );
  const reviewScope = /^\/v1\/operators\/cities\/([^/]+)\/store-publication-review\/(DIRECT|MARKETPLACE)$/.exec(url.pathname);
  const reviewPrefix = reviewScope ? "?after=" + reviewScope[1] + "." + reviewScope[2] + "." : "";
  const publicationReview = here === "http://localhost:13000" && reviewScope !== null && isPublicId(reviewScope[1]) &&
    method === "GET" && change === undefined && (url.search === "" ||
      (url.search.startsWith(reviewPrefix) && isPublicId(url.search.slice(reviewPrefix.length))));
  const cityPolicies = here === "http://localhost:13000" && (
    (/^\/v1\/operators\/cities\/[a-z0-9-]+\/(?:store-availability-policy|delivery-policy|fulfillment-policy\/(?:DIRECT|MARKETPLACE)|store-registration-policy\/(?:DIRECT|MARKETPLACE))$/.test(url.pathname) && url.search === "" &&
      ((method === "GET" && change === undefined) || (method === "PATCH" && change !== undefined))) ||
    (/^\/v1\/operators\/cities\/[a-z0-9-]+\/(?:store-availability-policy|store-registration-policy\/(?:DIRECT|MARKETPLACE))\/history$/.test(url.pathname) &&
      method === "GET" && change === undefined && catalogQuery(["limit", "beforeVersion"])) ||
    (/^\/v1\/operators\/cities\/[a-z0-9-]+\/delivery-policy\/preview$/.test(url.pathname) &&
      method === "POST" && change !== undefined && url.search === "")
  );
  const actorInbox = /^http:\/\/(customer|captain)\.bthwani\.localhost:/.test(here ?? "");
  const inbox = actorInbox && method === "GET" && url.pathname === dshOperations.listCurrentActorNotifications.path && change === undefined;
  const acknowledgement = actorInbox && method === "POST" && /^\/v1\/actors\/me\/notifications\/[^/]+\/read$/.test(url.pathname) &&
    url.search === "" && change === undefined;
  const customerOrders = /^http:\/\/customer\.bthwani\.localhost:/.test(here ?? "");
  const orderRead = method === "GET" && change === undefined &&
    ((customerOrders && url.pathname === dshOperations.listCurrentCustomerOrders.path &&
      (url.search === "" || /^\?after=order-[a-f0-9]{32}$/.test(url.search))) ||
      ((customerOrders || here === "http://localhost:13000") &&
        /^\/v1\/stores\/[a-z0-9-]+\/orders\/order-[a-f0-9]{32}\/preparation$/.test(url.pathname) && url.search === ""));
  const reviewSegment = /^\/v1\/operators\/captains\/([^/]+)\/standing$/.exec(url.pathname)?.[1];
  let validReviewActor = false;
  try {
    if (reviewSegment !== undefined) {
      const actor = decodeURIComponent(reviewSegment);
      validReviewActor = isIdentityActorId(actor) && actor !== "." && actor !== ".." &&
        !/[/\\]/.test(actor) && encodeURIComponent(actor) === reviewSegment;
    }
  } catch { /* malformed encoding is never admitted */ }
  const captainReview = here === "http://localhost:13000" && (
    (url.pathname === dshOperations.listOperatorCaptainStandings.path && method === "GET" &&
      change === undefined && catalogQuery(["status", "limit", "cursor"])) ||
    (validReviewActor && url.search === "" &&
      ((method === "GET" && change === undefined) || (method === "PATCH" && change !== undefined)))
  );
  const store = url.pathname.split("/")[4];
  const financeStanding = here === "http://localhost:13000" && method === "GET" &&
    isPublicId(store) && url.pathname === dshOperations.getOperatorStoreFinancialStanding.path.replace("{storeID}", store) &&
    url.search === "" && change === undefined;
  if (url.origin !== origin || (!publicationReview && !captainInterest && !cityPolicies && !cart && !customerCommerce && !standing && !merchant && !availability && !merchantCatalog && !operatorCatalog && !employees && !inbox && !acknowledgement && !orderRead && !financeStanding && !captainReview) ||
      !isIdentityOwnerGrant(grant)) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  return exchangePrivateOwner(url, grant, method, change, signal, admitPrivateOperation(url, method).policy.creationReplay ? [200, 201] : [200], responseByteLimit, dispatch);
}

async function exchangePrivateOwner(
  url: URL, bearer: string, method: OwnerMethod, change: unknown, signal: AbortSignal | undefined,
  acceptedStatuses: readonly number[], responseByteLimit: number | undefined, dispatch?: () => void,
): Promise<unknown> {
  const { policy } = admitPrivateOperation(url, method);
  // POST can carry read-only owner input. Only a contracted state-changing
  // operation can have an unknown mutation outcome.
  const mutating = method !== "GET" && !(method === "POST" && policy.readOnlyPost);
  const hasBody = method !== "GET" && change !== undefined;
  const stale = () => {
    if (signal?.aborted) {
      throw new DshPublicError(0, mutating ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
    }
  };
  const invalid = () => new DshPublicError(502, mutating ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
  stale();

  let response: Response;
  dispatch?.();
  stale();
  try {
    response = await fetchOwnerHeaders(url.toString(), {
      method, signal: signal ?? null, redirect: "error", credentials: "omit", cache: "no-store",
      headers: {
        Authorization: "Bearer " + bearer, Accept: "application/json",
        ...(hasBody ? { "Content-Type": "application/json" } : {}),
      },
      ...(hasBody ? { body: JSON.stringify(change) } : {}),
    });
  } catch {
    stale();
    throw new DshPublicError(0, mutating ? "OPERATION_RESULT_UNKNOWN" : policy.readUnavailable ? "OWNER_UNAVAILABLE" : "OWNER_NETWORK_UNAVAILABLE");
  }

  return consumeOwnerResponse(response, async () => {
    stale();
    if (!response.ok) {
      const code = await readFailure(response, policy, signal);
      stale();
      if (mutating && response.status >= 500) throw new DshPublicError(response.status, "OPERATION_RESULT_UNKNOWN");
      if (code !== undefined) throw new DshPublicError(response.status, code);
      if (response.status >= 500) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      if (!mutating && policy.readUnavailable) throw new DshPublicError(response.status, "OWNER_UNAVAILABLE");
      throw invalid();
    }
    if (!acceptedStatuses.includes(response.status)) throw invalid();

    let result: unknown;
    try {
      // A larger owner projection must supply its contract-derived byte budget.
      // All existing callers retain the original default text/byte bounds.
      result = await readBoundedOwnerJSON(response, responseByteLimit ?? defaultTextLimit, responseByteLimit, signal, "private-json");
    } catch {
      stale();
      throw invalid();
    }
    stale();
    if (policy.creationReplay) {
      const receipt = captureJsonRecord(result);
      if (typeof receipt?.replay !== "boolean" || response.status !== (receipt.replay ? 200 : 201)) throw invalid();
    }
    return result;
  });
}

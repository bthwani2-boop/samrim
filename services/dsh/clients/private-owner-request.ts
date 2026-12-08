import { captureJsonRecord, parseExplicitHttpOrigin } from "@bthwani/http-json";
import { type BrowserIdentitySession, createBrowserIdentitySession, IdentityClientError, identitySessionClock, identitySessionExpiryMilliseconds, isIdentityCredential, isIdentityOwnerGrant, parseBrowserIdentitySession } from "@bthwani/identity";
import { dshBrowserGrantRoles, dshBrowserRequestShapes, dshOperations } from "./generated/dsh-operations.ts";
/** Shared authenticated DSH transport for fixed owner-authored routes. */
import { browserDshOriginAdmitted, endpoint } from "./owner-endpoint.ts";
import { DshPublicError, settleDshOwnerRefusal, wireDshOwnerRefusal } from "./owner-error.ts";
import { consumeOwnerResponse, fetchOwnerHeaders, readBoundedOwnerJSON } from "./owner-response.ts";
import { isStoreRelation } from "./store-relation.ts";
import { isCaptainStandingActorId, isCompanyEmployeeId, isCustomerAddressId, isDshOperationId, isDshSafeVersionCursor, isNotificationId, isOrderId, isOrderStageScope, isPublicId, publicationReviewCursorStoreId } from "./wire-values.ts";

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
  readOrderStageTarget: orderRead,
  approveOrderStageTarget: { field: "error", statuses: { ...orderRead.statuses,
    409: ["VERSION_CONFLICT", "OPERATION_ID_REUSED"], 503: ["OWNER_UNAVAILABLE", "OPERATION_RESULT_UNKNOWN"] } },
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
  getCurrentCaptainActiveAssignment: captainRead,
  listCurrentCaptainDispatchOffers: captainRead,
  acceptCurrentCaptainDispatchOffer: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["DISPATCH_CONFLICT"] } },
  declineCurrentCaptainDispatchOffer: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["DISPATCH_CONFLICT"] } },
  confirmMerchantStoreOrderHandoff: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["FULFILLMENT_CONFLICT"] } },
  completeCurrentCaptainOrderPickup: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["FULFILLMENT_CONFLICT"] } },
  recordCurrentCaptainDeliveryOutcome: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["FULFILLMENT_CONFLICT"] } },
  completeMerchantStoreCustomerPickup: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["FULFILLMENT_CONFLICT"] } },
  inviteMerchantStoreCaptain: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["MEMBERSHIP_CONFLICT"] } },
  listCurrentCaptainStoreInvitations: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"] } },
  acceptCurrentCaptainStoreInvitation: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["MEMBERSHIP_CONFLICT"] } },
  declineCurrentCaptainStoreInvitation: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["MEMBERSHIP_CONFLICT"] } },
  listCurrentCaptainStoreMemberships: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"] } },
  leaveCurrentCaptainStoreMembership: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["MEMBERSHIP_CONFLICT"] } },
  changeMerchantStoreCaptainMembership: { field: "error", statuses: { ...captainRead.statuses, 405: ["METHOD_NOT_ALLOWED"], 409: ["MEMBERSHIP_CONFLICT"] } },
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

/** Settle only evidence that can change the operation's contracted outcome.
 * A server failure cannot establish whether a mutation committed. Unlisted
 * statuses cannot establish an owner refusal. Their unread bodies remain
 * with consumeOwnerResponse for disposal, not the bounded receipt decoder. */
async function settlePrivateFailure(response: Response, policy: FailurePolicy, mutating: boolean,
  assertCurrent: () => void, signal?: AbortSignal): Promise<never> {
  assertCurrent();
  const status = response.status;
  if (mutating && status >= 500) throw new DshPublicError(status, "OPERATION_RESULT_UNKNOWN");

  const permitted = policy.statuses[status];
  if (permitted?.length) {
    let code: unknown;
    try {
      const body = captureJsonRecord(await readBoundedOwnerJSON(response,
        policy.failureByteLimit ?? defaultTextLimit, policy.failureByteLimit, signal, "private-json"), [policy.field]);
      code = body?.[policy.field];
    } catch { /* An incomplete or inadmissible receipt cannot establish a refusal. */ }
    assertCurrent();
    if (typeof code === "string" && permitted.includes(code)) throw wireDshOwnerRefusal(status, code);
  }
  if (status >= 500) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  if (!mutating && policy.readUnavailable) throw new DshPublicError(status, "OWNER_UNAVAILABLE");
  throw new DshPublicError(502, mutating ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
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
    const requested = admitBrowserRequest(origin, path, method, change);
    if (requested.name !== operation || requested.role !== expectedRole) {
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
      const refusal = settleDshOwnerRefusal(failure, expiresAt);
      if (refusal) throw refusal;
      if (mutation) throw unknown();
      throw failure;
    }
    return Object.freeze({ value: result.value, expiresAt });
  }
  return Object.freeze({ session, execute });
}

// Route and role are owned by the generated operation and grant registries.
// This boundary checks the wire selector representation, not resource rights.
function browserRole(): BrowserRole | null {
  const here = parseExplicitHttpOrigin(globalThis.location?.origin);
  if (here?.origin === "http://localhost:13000") return "operator";
  for (const role of ["customer", "merchant", "captain"] as const) {
    if (here?.hostname === role + ".bthwani.localhost") return role;
  }
  return null;
}

function canonicalActorSegment(segment: string): boolean {
  try {
    const actor = decodeURIComponent(segment);
    return isCaptainStandingActorId(actor) && encodeURIComponent(actor) === segment;
  } catch { return false; }
}

function validPathSegment(parameter: string, value: string, operation: Operation): boolean {
  switch (parameter) {
    case "{storeID}": case "{cityID}": case "{verticalID}": case "{categoryID}":
      return isPublicId(value);
    case "{offerID}":
      return operation === "acceptCurrentCaptainDispatchOffer" || operation === "declineCurrentCaptainDispatchOffer"
        ? isDshOperationId(value)
        : isPublicId(value);
    case "{operationID}": case "{runID}": case "{invitationID}": case "{assignmentID}":
      return isDshOperationId(value);
    case "{addressID}": return isCustomerAddressId(value);
    case "{orderID}": return isOrderId(value);
    case "{relation}": return isStoreRelation(value);
    case "{mode}": case "{stage}": return operation === "readOrderStageTarget" || operation === "approveOrderStageTarget";
    case "{actorId}": case "{captainActorId}": return canonicalActorSegment(value);
    case "{eventId}": return isNotificationId(value);
    case "{id}": return operation === "markOperatorCaptainInterestContacted"
      ? /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value))
      : isCompanyEmployeeId(value);
    default: return false;
  }
}

function validBrowserQuery(url: URL, name: Operation, role: BrowserRole): boolean {
  const shape = dshBrowserRequestShapes[name as keyof typeof dshBrowserRequestShapes];
  if (!shape) return false;
  const seen = new Set<string>();
  // Do not accept encoded field names or separator aliases. Preserve encoded
  // user search values, whose content validation belongs to their owner.
  for (const part of url.search.slice(1).split("&")) {
    if (url.search === "") break;
    const separator = part.indexOf("=");
    if (separator < 1) return false;
    const key = part.slice(0, separator);
    if (!(shape.query as readonly string[]).includes(key) || seen.has(key)) return false;
    seen.add(key);
    const raw = part.slice(separator + 1);
    const value = url.searchParams.get(key);
    if (value === null || (value === "" && key !== "q")) return false;
    if (key === "addressId" && (!isCustomerAddressId(raw))) return false;
    if (key === "version" && !isDshSafeVersionCursor(raw)) return false;
    if (key === "expectedVersion" && !/^(?:0|[1-9][0-9]*)$/.test(raw)) return false;
    if (key === "includeOrderReadiness" && (role !== "customer" || raw !== "1")) return false;
    if (key === "after") {
      switch (name) {
        case "listCurrentCustomerAddresses": if (!isCustomerAddressId(raw)) return false; break;
        case "listCurrentCustomerOrders": if (!isOrderId(raw)) return false; break;
        case "listCurrentCustomerCheckoutIntents": if (!isDshOperationId(raw)) return false; break;
        case "listCurrentActorNotifications":
          if (!isNotificationId(raw) || (role === "captain" && raw.startsWith("order-ready-"))) return false;
          break;
        case "listOperatorStorePublicationReview": {
          const segments = url.pathname.split("/");
          const city = segments[4], relation = segments[6];
          if (!city || !isStoreRelation(relation) || !publicationReviewCursorStoreId(raw, city, relation)) return false;
          break;
        }
        default: if (!isPublicId(raw)) return false;
      }
    }
  }
  return shape.requiredQuery.every(key => seen.has(key));
}

function admitBrowserRequest(origin: string, path: string, method: OwnerMethod, change: unknown) {
  const unsafe = () => new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  const role = browserRole();
  if (!role || !browserDshOriginAdmitted(origin) || typeof path !== "string") throw unsafe();
  let url: URL;
  try { url = new URL(path, origin); } catch { throw unsafe(); }
  if (path !== url.pathname + url.search || url.origin !== origin || url.hash) throw unsafe();
  const { name, policy } = admitPrivateOperation(url, method);
  const grantRoles = dshBrowserGrantRoles[name as keyof typeof dshBrowserGrantRoles];
  const shape = dshBrowserRequestShapes[name as keyof typeof dshBrowserRequestShapes];
  if (!grantRoles || !(grantRoles as readonly BrowserRole[]).includes(role) ||
      !shape || shape.body !== (change !== undefined) || !validBrowserQuery(url, name, role)) throw unsafe();
  const segments = url.pathname.split("/");
  const template = dshOperations[name].path.split("/");
  if (!template.every((part, index) => !part.startsWith("{") || validPathSegment(part, segments[index] ?? "", name))) throw unsafe();
  if ((name === "readOrderStageTarget" || name === "approveOrderStageTarget") &&
      !isOrderStageScope(segments[template.indexOf("{mode}")], segments[template.indexOf("{stage}")])) throw unsafe();
  if (name === "markCurrentActorNotificationRead" && role === "captain" && segments[template.indexOf("{eventId}")]?.startsWith("order-ready-")) throw unsafe();
  return { name, policy, role, url };
}

export function browserOwnerRequest(origin: string, path: string, grant: string, method: OwnerMethod,
  change: unknown, signal: AbortSignal | undefined, responseByteLimit: number | undefined, dispatch?: () => void): Promise<unknown> {
  if (!isIdentityOwnerGrant(grant)) throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  const { url, policy } = admitBrowserRequest(origin, path, method, change);
  return exchangePrivateOwner(url, grant, method, change, signal, policy.creationReplay ? [200, 201] : [200], responseByteLimit, dispatch);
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
    if (!response.ok) return settlePrivateFailure(response, policy, mutating, stale, signal);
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

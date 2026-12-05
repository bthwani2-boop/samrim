import { type BrowserIdentitySession, createBrowserIdentitySession, identitySessionExpiryMilliseconds, isIdentityActorId } from "@bthwani/identity";
import { DshPublicError, isPublicId } from "./client-core.ts";
import { type CustomerAddressChange, customerAddressPageMaxBytes, isCustomerAddressId, normalizeCustomerAddressChange, parseCustomerAddress, parseCustomerAddressPage, parseCustomerAddressResult, parseDeliveryServiceability } from "./customer-addresses.ts";
import { type CheckoutCompositionChild, type CustomerCheckoutReviewInput, captureCheckoutCompositionChildren, captureCustomerCheckoutReviewInput, checkoutCompositionMaxBytes, customerCheckoutIntentPageMaxBytes, customerCheckoutReviewMaxBytes, parseCustomerCheckoutComposition, parseCustomerCheckoutIntentPage, parseCustomerCheckoutIntentReceipt, parseCustomerCheckoutReview } from "./customer-checkout-review.ts";
import { parseFavoriteStorePage, parseFavoriteStoreState } from "./favorite-stores.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { browserOwnerRequest } from "./private-owner-request.ts";

const invalid = () => new DshPublicError(400, "INVALID_REQUEST");
const unknown = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
const denied = () => new DshPublicError(401, "UNAUTHENTICATED");
const operationId = (value: unknown): value is string => typeof value === "string" && value.length >= 8 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);

type Operation = "listCurrentCustomerAddresses" | "getCurrentCustomerAddress" | "saveCurrentCustomerAddress" |
  "evaluateCurrentCustomerDeliveryAddress" | "reviewCurrentCustomerCheckout" | "readCurrentCustomerCheckoutComposition" |
  "recordCurrentCustomerCheckoutComposition" | "listCurrentCustomerCheckoutIntents" |
  "readCurrentCustomerCheckoutIntent" | "recordCurrentCustomerCheckoutIntent" | "listCurrentCustomerFavoriteStores" | "getCurrentCustomerFavoriteStore" | "setCurrentCustomerFavoriteStore";

/** The owner remains responsible for pricing, eligibility, persistence and
 * idempotency. The browser never carries the native credential. */
export function createBrowserCustomerCommerce(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { actorId, role, familyId, sessionExpiresAt } = session;
  if (!isIdentityActorId(actorId) || role !== "customer") throw denied();
  const family = Object.freeze({ actorId, familyId });
  const initialExpiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const identity = createBrowserIdentitySession(identityOrigin, role);

  async function execute<T>(signal: AbortSignal, operation: Operation, path: string, change: unknown,
    parse: (value: unknown) => T, limit?: number, dispatch: () => void = () => {}) {
    const mutation = operation === "saveCurrentCustomerAddress" || operation === "recordCurrentCustomerCheckoutComposition" ||
      operation === "setCurrentCustomerFavoriteStore" || operation === "recordCurrentCustomerCheckoutIntent";
    if (initialExpiry === null || initialExpiry <= Date.now()) throw denied();
    if (!identity.configured() || !/^http:\/\/dsh\.bthwani\.localhost:[1-9][0-9]{0,4}$/.test(origin)) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    signal.throwIfAborted();
    const { grant, expiresAt: grantExpiry } = await identity.authorizeOwner(signal, family, operation);
    signal.throwIfAborted();
    if (grantExpiry <= Date.now() || initialExpiry <= Date.now()) throw denied();
    dispatch();
    let result: { value: T } | undefined;
    let failure: unknown;
    try {
      result = { value: parse(await browserOwnerRequest(origin, path, grant, dshOperations[operation].method, change, signal, limit)) };
    } catch (error) { failure = error; }
    let expiresAt: number;
    try {
      signal.throwIfAborted();
      const after = await identity.observe(signal, family);
      signal.throwIfAborted();
      const expiry = after.session && identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
      if (!after.enabled || !after.session || expiry === null || after.renewalRequired || grantExpiry <= Date.now()) throw denied();
      expiresAt = Math.min(initialExpiry, expiry);
      if (expiresAt <= Date.now()) throw denied();
    } catch (error) {
      if (mutation) throw unknown();
      throw error;
    }
    if (!result) {
      if (mutation && !(failure instanceof DshPublicError && [400, 401, 403, 404, 409].includes(failure.status))) throw unknown();
      throw failure;
    }
    return { value: result.value, expiresAt };
  }

  return {
    listAddresses(signal: AbortSignal, after?: string) {
      if (after !== undefined && !isCustomerAddressId(after)) throw invalid();
      const id = "listCurrentCustomerAddresses";
      return execute(signal, id, dshOperations[id].path + (after === undefined ? "" : "?after=" + after), undefined,
        raw => parseCustomerAddressPage(raw, actorId, after), customerAddressPageMaxBytes);
    },
    getAddress(signal: AbortSignal, address: string) {
      if (!isCustomerAddressId(address)) throw invalid();
      const id = "getCurrentCustomerAddress";
      return execute(signal, id, dshOperations[id].path.replace("{addressID}", address), undefined,
        raw => parseCustomerAddress(raw, actorId, address));
    },
    saveAddress(signal: AbortSignal, address: string, input: CustomerAddressChange, dispatch?: () => void) {
      const command = normalizeCustomerAddressChange(input);
      if (!isCustomerAddressId(address) || !command) throw invalid();
      const id = "saveCurrentCustomerAddress";
      return execute(signal, id, dshOperations[id].path.replace("{addressID}", address), command,
        raw => parseCustomerAddressResult(raw, actorId, address, command), undefined, dispatch);
    },
    serviceability(signal: AbortSignal, store: string, address: string) {
      if (!isPublicId(store) || !isCustomerAddressId(address)) throw invalid();
      const id = "evaluateCurrentCustomerDeliveryAddress";
      return execute(signal, id, dshOperations[id].path.replace("{storeID}", store) + "?addressId=" + address, undefined,
        raw => parseDeliveryServiceability(raw, actorId, store, address));
    },
    review(signal: AbortSignal, store: string, input: CustomerCheckoutReviewInput) {
      const command = captureCustomerCheckoutReviewInput(input);
      if (!isPublicId(store) || !command) throw invalid();
      const id = "reviewCurrentCustomerCheckout";
      return execute(signal, id, dshOperations[id].path.replace("{storeID}", store), command,
        raw => parseCustomerCheckoutReview(raw, store, actorId, command), customerCheckoutReviewMaxBytes);
    },
    listIntents(signal: AbortSignal, store: string, after?: string) {
      if (!isPublicId(store) || (after !== undefined && !operationId(after))) throw invalid();
      const id = "listCurrentCustomerCheckoutIntents";
      const path = dshOperations[id].path.replace("{storeID}", store) + (after === undefined ? "" : "?after=" + encodeURIComponent(after));
      return execute(signal, id, path, undefined,
        raw => parseCustomerCheckoutIntentPage(raw, actorId, store, after), customerCheckoutIntentPageMaxBytes);
    },
    readIntent(signal: AbortSignal, store: string, operation: string) {
      if (!isPublicId(store) || !operationId(operation)) throw invalid();
      const id = "readCurrentCustomerCheckoutIntent";
      const path = dshOperations[id].path.replace("{storeID}", store).replace("{operationID}", operation);
      return execute(signal, id, path, undefined, raw => parseCustomerCheckoutIntentReceipt(raw, actorId, store, operation), 4096);
    },
    recordIntent(signal: AbortSignal, store: string, operation: string, input: CustomerCheckoutReviewInput, dispatch?: () => void) {
      const command = captureCustomerCheckoutReviewInput(input);
      if (!isPublicId(store) || !operationId(operation) || !command) throw invalid();
      const id = "recordCurrentCustomerCheckoutIntent";
      const path = dshOperations[id].path.replace("{storeID}", store).replace("{operationID}", operation);
      return execute(signal, id, path, command, raw => parseCustomerCheckoutIntentReceipt(raw, actorId, store, operation, command), 4096, dispatch);
    },
    readComposition(signal: AbortSignal, operation: string) {
      if (!operationId(operation)) throw invalid();
      const id = "readCurrentCustomerCheckoutComposition";
      return execute(signal, id, dshOperations[id].path.replace("{operationID}", operation), undefined,
        raw => parseCustomerCheckoutComposition(raw, actorId, operation), checkoutCompositionMaxBytes);
    },
    recordComposition(signal: AbortSignal, operation: string, selection: readonly CheckoutCompositionChild[], dispatch?: () => void) {
      const children = captureCheckoutCompositionChildren(selection);
      if (!operationId(operation) || !children) throw invalid();
      const id = "recordCurrentCustomerCheckoutComposition";
      return execute(signal, id, dshOperations[id].path.replace("{operationID}", operation), { children },
        raw => {
          const receipt = parseCustomerCheckoutComposition(raw, actorId, operation);
          if (receipt.children.length !== children.length || children.some((child, i) =>
            child.storeId !== receipt.children[i]?.storeId || child.operationId !== receipt.children[i]?.operationId)) throw unknown();
          return receipt;
        }, checkoutCompositionMaxBytes, dispatch);
    },
    listFavorites(signal: AbortSignal, after?: string) {
      if (after !== undefined && !isPublicId(after)) throw invalid();
      const id = "listCurrentCustomerFavoriteStores";
      return execute(signal, id, dshOperations[id].path + (after === undefined ? "" : "?after=" + after), undefined,
        raw => parseFavoriteStorePage(raw, actorId, after));
    },
    getFavorite(signal: AbortSignal, store: string) {
      if (!isPublicId(store)) throw invalid();
      const id = "getCurrentCustomerFavoriteStore";
      return execute(signal, id, dshOperations[id].path.replace("{storeID}", store), undefined,
        raw => parseFavoriteStoreState(raw, actorId, store));
    },
    setFavorite(signal: AbortSignal, store: string, favorite: boolean, dispatch?: () => void) {
      if (!isPublicId(store) || typeof favorite !== "boolean") throw invalid();
      const id = "setCurrentCustomerFavoriteStore";
      return execute(signal, id, dshOperations[id].path.replace("{storeID}", store), { favorite },
        raw => parseFavoriteStoreState(raw, actorId, store, favorite), undefined, dispatch);
    },
  };
}
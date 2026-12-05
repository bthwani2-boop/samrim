import { type CustomerAddressChange, createBrowserCustomerCommerce, customerAddressPageMaxBytes, DshPublicError, isCustomerAddressId, isPublicId, normalizeCustomerAddressChange, parseCustomerAddress, parseCustomerAddressPage, parseCustomerAddressResult, parseDeliveryServiceability } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { type AddressOperation, addressDenied, addressInvalid, addressUnavailable, definitiveAddressRejection, runAddressOperation, verifyAddressActor } from "./address-session.ts";

const route = "/api/customer-auth/addresses";
type BrowserOwner = ReturnType<typeof createBrowserCustomerCommerce>;
function identityFailure(error: unknown): never {
  if (error instanceof IdentityClientError &&
      (error.code === "SESSION_CONTEXT_CHANGED" || (error.status === 401 && error.code === "UNAUTHORIZED"))) throw addressDenied();
  throw error;
}
async function directSession(signal: AbortSignal, actor: string | undefined, familyId: string | undefined, renew: boolean) {
  if ((actor === undefined) !== (familyId === undefined)) throw addressDenied();
  const expected = actor !== undefined && familyId !== undefined ? Object.freeze({ actorId: actor, familyId }) : undefined;
  const identity = directCustomerSession();
  try {
    const state = renew ? await identity.renew(signal, expected) : await identity.observe(signal, expected);
    signal.throwIfAborted();
    if (!state.enabled) throw addressUnavailable();
    if (!state.session || state.renewalRequired) throw addressDenied();
    const expiresAt = identitySessionExpiryMilliseconds(state.session.sessionExpiresAt);
    if (expiresAt === null || expiresAt <= Date.now()) throw addressDenied();
    return state.session;
  } catch (error) { return identityFailure(error); }
}

export function verifyAddressSession(signal: AbortSignal, actor: string | undefined, familyId: string | undefined) {
  return runAddressOperation(signal, "session", async lifetime => {
    if (usesDirectCustomerSession()) return directSession(lifetime, actor, familyId, false);
    if (familyId !== undefined) throw addressDenied();
    return verifyAddressActor(readCustomerAdmission, lifetime, actor);
  });
}

async function directExecute<T extends { actorId: string }>(signal: AbortSignal, dispatch: () => void,
  actor: string | undefined, familyId: string | undefined, kind: AddressOperation,
  operation: (owner: BrowserOwner, signal: AbortSignal, dispatch: () => void) => Promise<{ value: T; expiresAt: number }>) {
  const session = await directSession(signal, actor, familyId, true);
  const origins = directCustomerOwnerOrigins();
  // The SDK settles the initiating family on both success and failure.
  // Only Identity can prove session loss; a DSH denial is not logout.
  // Never re-observe after a dispatched write: its unknown outcome must
  // remain unknown and be reconciled by the existing mutation recovery.
  try {
    const receipt = await operation(createBrowserCustomerCommerce(origins.identity, origins.dsh, session), signal, dispatch);
    signal.throwIfAborted();
    if (receipt.expiresAt <= Date.now()) throw addressUnavailable();
    return { ...receipt, familyId: session.familyId };
  } catch (error) {
    signal.throwIfAborted();
    if (definitiveAddressRejection(error, kind)) throw error;
    if (error instanceof IdentityClientError) return identityFailure(error);
    throw addressUnavailable();
  }
}

async function transitionExecute<T extends { actorId: string }>(
  lifetime: AbortSignal, dispatch: () => void, expected: string | undefined, kind: AddressOperation, path: string, query: URLSearchParams,
  parse: (value: unknown, actor: string) => T, command?: CustomerAddressChange,
) {
  const before = await verifyAddressActor(readCustomerAdmission, lifetime, expected);
  dispatch();
  let value: T | undefined;
  let rejection: DshPublicError | undefined;
  try {
    const reply = await fetch(path + (query.size ? "?" + query.toString() : ""), {
      method: command ? "PUT" : "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
      headers: { "X-Customer-Context": encodeURIComponent(before.actorId),
        ...(command ? { "Content-Type": "application/json" } : {}) },
      ...(command ? { body: JSON.stringify(command) } : {}),
    });
    try {
      lifetime.throwIfAborted();
      if (reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
        const maxBytes = kind === "list" && reply.status === 200 ? customerAddressPageMaxBytes : 32 * 1024;
        const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes, timeoutMs: 2000 });
        lifetime.throwIfAborted();
        if (reply.status === 200) {
          value = parse(body, before.actorId);
        } else if (body && typeof body === "object" && !Array.isArray(body) &&
          Object.keys(body).length === 1 && "error" in body && typeof body.error === "string") {
          const error = new DshPublicError(reply.status, body.error);
          if (definitiveAddressRejection(error, kind)) rejection = error;
        }
      }
    } finally { discardResponse(reply); }
  } catch { lifetime.throwIfAborted(); }
  const after = await verifyAddressActor(readCustomerAdmission, lifetime, before.actorId);
  const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt));
  lifetime.throwIfAborted();
  if (!(expiresAt > Date.now())) throw addressDenied();
  if (rejection) throw rejection;
  if (!value || value.actorId !== after.actorId) throw addressUnavailable();
  return { value, expiresAt, familyId: undefined };
}

async function execute<T extends { actorId: string }>(
  signal: AbortSignal, actor: string | undefined, familyId: string | undefined, kind: AddressOperation, path: string, query: URLSearchParams,
  parse: (value: unknown, actor: string) => T,
  direct: (owner: BrowserOwner, signal: AbortSignal, dispatch: () => void) => Promise<{ value: T; expiresAt: number }>,
  command?: CustomerAddressChange,
) {
  return runAddressOperation<{ value: T; expiresAt: number; familyId: string | undefined }>(signal, kind, (lifetime, dispatch) => {
    if (usesDirectCustomerSession()) return directExecute(lifetime, dispatch, actor, familyId, kind, direct);
    if (familyId !== undefined) throw addressDenied();
    return transitionExecute(lifetime, dispatch, actor, kind, path, query, parse, command);
  });
}

export async function readVerifiedAddresses(signal: AbortSignal, actor?: string, after?: string, familyId?: string) {
  if (after !== undefined && !isCustomerAddressId(after)) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "list", route, new URLSearchParams(after ? { after } : {}),
    (value, current) => parseCustomerAddressPage(value, current, after), (owner, lifetime) => owner.listAddresses(lifetime, after));
  return { page: result.value, expiresAt: result.expiresAt, familyId: result.familyId };
}
export async function readVerifiedAddress(signal: AbortSignal, actor: string, id: string, familyId?: string) {
  if (!isCustomerAddressId(id)) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "read", route, new URLSearchParams({ addressId: id }),
    (value, current) => parseCustomerAddress(value, current, id), (owner, lifetime) => owner.getAddress(lifetime, id));
  return { address: result.value.address, expiresAt: result.expiresAt };
}
export async function writeVerifiedAddress(actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal, familyId?: string) {
  const command = normalizeCustomerAddressChange(change);
  if (!isCustomerAddressId(id) || !command) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "save", route, new URLSearchParams({ addressId: id }),
    (value, current) => parseCustomerAddressResult(value, current, id, command),
    (owner, lifetime, dispatch) => owner.saveAddress(lifetime, id, command, dispatch), command);
  return result.value;
}
export async function readVerifiedDeliveryServiceability(actor: string, store: string, address: string, signal: AbortSignal, familyId?: string) {
  if (!isCustomerAddressId(address) || !isPublicId(store)) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "serviceability", "/api/customer-auth/serviceability", new URLSearchParams({ storeId: store, addressId: address }),
    (value, current) => parseDeliveryServiceability(value, current, store, address), (owner, lifetime) => owner.serviceability(lifetime, store, address));
  return { value: result.value, expiresAt: result.expiresAt };
}

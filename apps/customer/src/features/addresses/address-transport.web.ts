import { type CustomerAddressChange, createBrowserCustomerCommerce, isCustomerAddressId, isPublicId, normalizeCustomerAddressChange } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession } from "../access/customer-session-transport.web.ts";
import { type AddressOperation, addressDenied, addressInvalid, addressUnavailable, definitiveAddressRejection, runAddressOperation } from "./address-session.ts";

type BrowserOwner = ReturnType<typeof createBrowserCustomerCommerce>;
function identityFailure(error: unknown): never {
  if (error instanceof IdentityClientError &&
      (error.code === "SESSION_CONTEXT_CHANGED" || (error.status === 401 && error.code === "UNAUTHORIZED"))) throw addressDenied();
  throw error;
}
async function currentSession(signal: AbortSignal, actor: string | undefined, familyId: string | undefined, renew: boolean) {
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
  return runAddressOperation(signal, "session", lifetime => currentSession(lifetime, actor, familyId, false));
}

async function execute<T extends { actorId: string }>(
  signal: AbortSignal, actor: string | undefined, familyId: string | undefined, kind: AddressOperation,
  operation: (owner: BrowserOwner, signal: AbortSignal, dispatch: () => void) => Promise<{ value: T; expiresAt: number }>,
) {
  return runAddressOperation<{ value: T; expiresAt: number; familyId: string }>(signal, kind, async (lifetime, dispatch) => {
    const session = await currentSession(lifetime, actor, familyId, true);
    const origins = directCustomerOwnerOrigins();
    try {
      const receipt = await operation(createBrowserCustomerCommerce(origins.identity, origins.dsh, session), lifetime, dispatch);
      lifetime.throwIfAborted();
      if (receipt.expiresAt <= Date.now()) throw addressUnavailable();
      return { ...receipt, familyId: session.familyId };
    } catch (error) {
      lifetime.throwIfAborted();
      if (definitiveAddressRejection(error, kind)) throw error;
      if (error instanceof IdentityClientError) return identityFailure(error);
      throw addressUnavailable();
    }
  });
}

export async function readVerifiedAddresses(signal: AbortSignal, actor?: string, after?: string, familyId?: string) {
  if (after !== undefined && !isCustomerAddressId(after)) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "list", (owner, lifetime) => owner.listAddresses(lifetime, after));
  return { page: result.value, expiresAt: result.expiresAt, familyId: result.familyId };
}
export async function readVerifiedAddress(signal: AbortSignal, actor: string, id: string, familyId?: string) {
  if (!isCustomerAddressId(id)) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "read", (owner, lifetime) => owner.getAddress(lifetime, id));
  return { address: result.value.address, expiresAt: result.expiresAt };
}
export async function writeVerifiedAddress(actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal, familyId?: string) {
  const command = normalizeCustomerAddressChange(change);
  if (!isCustomerAddressId(id) || !command) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "save", (owner, lifetime, dispatch) => owner.saveAddress(lifetime, id, command, dispatch));
  return result.value;
}
export async function readVerifiedDeliveryServiceability(actor: string, store: string, address: string, signal: AbortSignal, familyId?: string) {
  if (!isCustomerAddressId(address) || !isPublicId(store)) throw addressInvalid();
  const result = await execute(signal, actor, familyId, "serviceability", (owner, lifetime) => owner.serviceability(lifetime, store, address));
  return { value: result.value, expiresAt: result.expiresAt };
}

import { type CustomerAddressChange, createBrowserCustomerCommerce, isCustomerAddressId, isPublicId, normalizeCustomerAddressChange, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { IdentityClientError, isIdentitySessionContextLost, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import type { OwnerOperationClock } from "../access/owner-operation-lifetime.ts";
import { type AddressOperation, addressDenied, addressInvalid, addressUnavailable, definitiveAddressRejection, runAddressOperation } from "./address-operations.ts";

type BrowserOwner = ReturnType<typeof createBrowserCustomerCommerce>;
function identityFailure(error: unknown): never {
  if (isIdentitySessionContextLost(error)) throw addressDenied();
  throw error;
}
async function currentSession(signal: AbortSignal, actor: string | undefined, familyId: string | undefined, renew: boolean, now: OwnerOperationClock) {
  try {
    const state = await readCustomerBrowserAdmission(signal, actor, familyId, renew, now);
    return state;
  } catch (error) { return identityFailure(error); }
}

export function verifyAddressSession(signal: AbortSignal, actor: string | undefined, familyId: string | undefined) {
  return runAddressOperation(signal, "session", async (lifetime, _dispatch, now, constrain) => {
    const before = await currentSession(lifetime, actor, familyId, false, now);
    constrain(before.expiresAt, before.session);
    return before.session;
  });
}

async function execute<T extends { actorId: string }>(
  signal: AbortSignal, actor: string | undefined, familyId: string | undefined, kind: AddressOperation,
  operation: (owner: BrowserOwner, signal: AbortSignal, dispatch: () => void) => Promise<{ value: T; expiresAt: number }>,
) {
  return runAddressOperation<{ value: T; expiresAt: number; familyId: string }>(signal, kind, async (lifetime, dispatch, now, constrain) => {
    const { session, expiresAt } = await currentSession(lifetime, actor, familyId, true, now);
    constrain(expiresAt, session);
    const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    try {
      const receipt = await operation(createBrowserCustomerCommerce(identityOrigin, dshOrigin, session), lifetime, dispatch);
      lifetime.throwIfAborted();
      if (receipt.expiresAt <= now()) throw addressUnavailable();
      constrain(receipt.expiresAt);
      return { ...receipt, familyId: session.familyId };
    } catch (error) {
      lifetime.throwIfAborted();
      if (definitiveAddressRejection(error, kind)) {
        if (error.settledExpiresAt === undefined) throw addressUnavailable();
        constrain(error.settledExpiresAt);
        throw error;
      }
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

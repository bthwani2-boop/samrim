import {
  type CustomerCartChange, DshCartError, readCurrentCustomerCart,
  readCurrentCustomerCartMerchandiseEstimate, replaceCurrentCustomerCart,
} from "@bthwani/dsh";
import { mobileRecoveryStorage as customerRecoveryStorage } from "@bthwani/expo-experience/recovery-storage";
import { IdentityClientError } from "@bthwani/identity";
import { readNativeCustomerAdmission } from "../access/customer-owner-session";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createCartTransport } from "./cart-operations";

async function execute<T>(actor: string, signal: AbortSignal,
  operation: (origin: string, bearer: string) => Promise<T>, actorOf: (value: T) => string): Promise<{ value: T; expiresAt: number }> {
  const target = customerOwnerConfiguration.nativeDshOrigin;
  if (target === null) throw new DshCartError(503, "OWNER_UNAVAILABLE");
  const result = await withVerifiedNativeCustomerRead(signal, async bearer => {
    const value = await operation(target, bearer);
    return { actorId: actorOf(value), value };
  }, actor);
  if (result.kind === "signed-out") throw new IdentityClientError(401, "UNAUTHORIZED");
  signal.throwIfAborted();
  if (result.kind === "settled-error") {
    const error = result.error;
    if (error instanceof DshCartError) throw new DshCartError(error.status, error.code, result.expiresAt);
    throw error;
  }
  if (result.kind !== "ready") throw new DshCartError(503, "OWNER_UNAVAILABLE");
  return { value: result.value.value, expiresAt: result.expiresAt };
}

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  admit(signal, expected, now) {
    if (customerOwnerConfiguration.nativeDshOrigin === null) throw new DshCartError(503, "OWNER_UNAVAILABLE");
    if (expected?.familyId !== undefined) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    return readNativeCustomerAdmission(readCustomerAdmission, signal, expected?.actorId, now);
  },
  cart: (store, actor, signal) => execute(actor, signal, (owner, bearer) =>
    readCurrentCustomerCart(owner, bearer, store, actor, signal), value => value.actorId),
  estimate: (store, actor, version, signal) => execute(actor, signal, (owner, bearer) =>
    readCurrentCustomerCartMerchandiseEstimate(owner, bearer, store, actor, version, signal), value => value.actorId),
  replace: (store, actor, change: CustomerCartChange, signal, dispatch) => execute(actor, signal, (owner, bearer) => {
    signal.throwIfAborted();
    dispatch();
    return replaceCurrentCustomerCart(owner, bearer, store, actor, change, signal);
  }, value => value.cart.actorId),
}, customerRecoveryStorage);

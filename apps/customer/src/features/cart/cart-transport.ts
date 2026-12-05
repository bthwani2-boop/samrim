import {
  type CustomerCartChange, DshCartError, readCurrentCustomerCart,
  readCurrentCustomerCartMerchandiseEstimate, replaceCurrentCustomerCart,
} from "@bthwani/dsh";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerNativeDshOrigin } from "../access/owner-configuration";
import { mutationRecoveryStorage } from "../mutation-recovery/recovery-storage";
import { createCartTransport } from "./cart-transport-core";

export type { CartReadState, MerchandiseEstimateReadState } from "./cart-transport-core";
export const cartCheckoutAvailable = () => true;

async function execute<T>(actor: string, signal: AbortSignal,
  operation: (origin: string, bearer: string) => Promise<T>, actorOf: (value: T) => string): Promise<{ value: T; expiresAt: number }> {
  const target = customerNativeDshOrigin;
  if (target === null) throw new DshCartError(503, "OWNER_UNAVAILABLE");
  const result = await withVerifiedNativeCustomerRead(signal, async bearer => {
    try {
      const value = await operation(target, bearer);
      return { actorId: actorOf(value), value, error: null } as const;
    } catch (error) { return { actorId: actor, value: null, error } as const; }
  }, actor);
  if (result.kind !== "ready") throw new DshCartError(result.kind === "signed-out" ? 401 : 503,
    result.kind === "signed-out" ? "UNAUTHORIZED" : "OWNER_UNAVAILABLE");
  signal.throwIfAborted();
  if (result.value.value === null) throw result.value.error;
  return { value: result.value.value, expiresAt: result.expiresAt };
}

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  admit: readCustomerAdmission,
  cart: (store, actor, signal) => execute(actor, signal, (owner, bearer) =>
    readCurrentCustomerCart(owner, bearer, store, actor, signal), value => value.actorId),
  estimate: (store, actor, version, signal) => execute(actor, signal, (owner, bearer) =>
    readCurrentCustomerCartMerchandiseEstimate(owner, bearer, store, actor, version, signal), value => value.actorId),
  replace: (store, actor, change: CustomerCartChange, signal, dispatch) => execute(actor, signal, (owner, bearer) => {
    signal.throwIfAborted();
    dispatch();
    return replaceCurrentCustomerCart(owner, bearer, store, actor, change, signal);
  }, value => value.cart.actorId),
}, mutationRecoveryStorage);

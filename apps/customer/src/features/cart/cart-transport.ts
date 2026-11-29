import {
  type CustomerCartChange, DshCartError, readCurrentCustomerCart,
  readCurrentCustomerCartMerchandiseEstimate, replaceCurrentCustomerCart,
} from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { createCartTransport } from "./cart-transport-core";

export type { CartReadState, MerchandiseEstimateReadState } from "./cart-transport-core";

function origin() {
  const identity = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN;
  const owner = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN;
  if (Platform.OS !== "android" || isDevice !== false || !identity || !owner ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(owner)) throw new DshCartError(503, "OWNER_UNAVAILABLE");
  const i = new URL(identity), d = new URL(owner);
  if (i.origin !== identity || d.origin !== owner || i.port === d.port) throw new DshCartError(503, "OWNER_UNAVAILABLE");
  return owner;
}
async function execute<T>(actor: string, signal: AbortSignal,
  operation: (origin: string, bearer: string) => Promise<T>, actorOf: (value: T) => string): Promise<T> {
  const target = origin();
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
  return result.value.value;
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
});

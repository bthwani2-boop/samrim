import {
  type CustomerCartChange, DshCartError, readCurrentCustomerCart,
  readCurrentCustomerCartMerchandiseEstimate, replaceCurrentCustomerCart,
} from "@bthwani/dsh";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerNativeDshOrigin } from "../access/owner-configuration";
import { withNativeCustomerJournal } from "../mutation-recovery/recovery-core";
import { createCartTransport } from "./cart-transport-core";

const recoveryPort = {
  read: async (key: string) => SecureStore.getItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
  write: async (key: string, value: string) => { await (SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  remove: async (key: string) => { await (SecureStore.deleteItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  lock: async <T,>(key: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> => {
    return withNativeCustomerJournal(Platform.OS, key, signal, action);
  },
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
};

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
}, recoveryPort);

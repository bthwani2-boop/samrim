import {
  isolatedNativeWltOrigin, readCurrentCustomerOrderPaymentAllocation, readCurrentCustomerWallet, readCurrentCustomerWalletTransactions,
} from "@bthwani/wlt";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { orderPaymentQuery } from "./order-payment-selector";
import { readNativeFinance as readBoundFinance } from "./wallet-read-lifetime";

async function readNativeFinance<T extends { actorId: string }>(
  signal: AbortSignal, read: (origin: string, bearer: string, lifetime: AbortSignal, actorId: string) => Promise<T>, expectedActorId?: string,
) {
  signal.throwIfAborted();
  const origin = isolatedNativeWltOrigin(Platform.OS, isDevice,
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN, __DEV__, "read");
  if (!origin) return { kind: "unavailable" } as const;
  return readBoundFinance(withVerifiedNativeCustomerRead, signal, (bearer, lifetime, actorId) => read(origin, bearer, lifetime, actorId), expectedActorId);
}

export async function readNativeWallet(signal: AbortSignal, expectedActorId?: string) {
  const result = await readNativeFinance(signal, (origin, bearer, lifetime, actorId) =>
    readCurrentCustomerWallet(origin, bearer, actorId, lifetime), expectedActorId);
  return result.kind === "ready"
    ? { kind: "ready" as const, balance: result.value, expiresAt: result.expiresAt } : result;
}

export async function readNativeWalletTransactions(signal: AbortSignal, cursor?: string, expectedActorId?: string) {
  const result = await readNativeFinance(signal, (origin, bearer, lifetime, actorId) =>
    readCurrentCustomerWalletTransactions(origin, bearer, actorId, lifetime, cursor), expectedActorId);
  return result.kind === "ready"
    ? { kind: "ready" as const, history: result.value, expiresAt: result.expiresAt } : result;
}

export async function readOrderPayment(actorId: string, storeId: string, checkoutId: string, signal: AbortSignal) {
  if (!orderPaymentQuery(storeId, checkoutId)) return { kind: "unavailable" } as const;
  const result = await readNativeFinance(signal, (origin, bearer, lifetime) =>
    readCurrentCustomerOrderPaymentAllocation(origin, bearer, actorId, checkoutId, lifetime), actorId);
  return result.kind === "ready" && result.value.allocation && result.value.allocation.storeId !== storeId
    ? { kind: "unavailable" } as const : result;
}

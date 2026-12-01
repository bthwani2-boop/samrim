import {
  isolatedNativeWltOrigin, readCurrentCustomerWallet, readCurrentCustomerWalletTransactions,
} from "@bthwani/wlt";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";

async function readNativeFinance<T extends { actorId: string }>(
  signal: AbortSignal, read: (origin: string, bearer: string) => Promise<T>, expectedActorId?: string,
) {
  signal.throwIfAborted();
  const origin = isolatedNativeWltOrigin(Platform.OS, isDevice,
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN);
  if (!origin) return { kind: "unavailable" } as const;
  try {
    return await withVerifiedNativeCustomerRead(signal, bearer => read(origin, bearer), expectedActorId);
  } catch {
    signal.throwIfAborted();
    // The native Identity boundary returns signed-out explicitly. An owner
    // refusal, network error or unverified result cannot establish session loss.
    return { kind: "unavailable" } as const;
  }
}

export async function readNativeWallet(signal: AbortSignal, expectedActorId?: string) {
  const result = await readNativeFinance(signal, (origin, bearer) =>
    readCurrentCustomerWallet(origin, bearer, signal), expectedActorId);
  return result.kind === "ready"
    ? { kind: "ready" as const, balance: result.value, expiresAt: result.expiresAt } : result;
}

export async function readNativeWalletTransactions(signal: AbortSignal, cursor?: string, expectedActorId?: string) {
  const result = await readNativeFinance(signal, (origin, bearer) =>
    readCurrentCustomerWalletTransactions(origin, bearer, signal, cursor), expectedActorId);
  return result.kind === "ready"
    ? { kind: "ready" as const, history: result.value, expiresAt: result.expiresAt } : result;
}

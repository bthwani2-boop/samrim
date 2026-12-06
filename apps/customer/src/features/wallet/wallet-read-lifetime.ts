import { isCustomerCheckoutId, isPublicId } from "@bthwani/dsh";
import { createIdentityExpiryClock } from "@bthwani/identity";
import {
  decodeFundingHistoryCursor, readCurrentCustomerOrderPaymentAllocation, readCurrentCustomerWallet, readCurrentCustomerWalletTransactions,
} from "@bthwani/wlt";
import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

export type WalletReadResult<T> = { kind: "ready"; value: T; expiresAt: number; familyId?: string } | { kind: "signed-out" | "unavailable" };
type NativeRead = ReturnType<typeof createCustomerNativeSession>["withRead"];
const readBudgetMs = 10_000;

// The financial read owns one lifetime across Identity, transport and final
// publication. Cancellation retires even an uncooperative dependency; it
// cannot grant permission to bypass an Identity credential mutation lock.
export async function runWalletRead<T>(
  caller: AbortSignal,
  read: (signal: AbortSignal, check: () => void) => Promise<WalletReadResult<T>>,
): Promise<WalletReadResult<T>> {
  caller.throwIfAborted();
  const expiryNow = createIdentityExpiryClock();
  const cutoff = performance.now() + readBudgetMs;
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const check = () => {
    if (!Number.isFinite(expiryNow()) || !(performance.now() < cutoff)) deadline.abort();
    signal.throwIfAborted();
  };
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), readBudgetMs);
  try {
    check();
    const result = await Promise.race([read(signal, check), stopped]);
    check();
    if (result.kind === "ready" && (!Number.isFinite(result.expiresAt) || result.expiresAt <= expiryNow())) {
      return { kind: "unavailable" };
    }
    return result;
  } catch {
    caller.throwIfAborted();
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}

/** Native readers cannot consume a browser family. */
export function createNativeWalletReaders(origin: string | null, withRead: NativeRead) {
  function execute<T extends { actorId: string }>(
    caller: AbortSignal,
    read: (origin: string, bearer: string, lifetime: AbortSignal, actorId: string) => Promise<T>, expectedActorId?: string, familyId?: string,
  ): Promise<WalletReadResult<T>> {
    return runWalletRead(caller, async (signal, check) => {
      if (familyId !== undefined) return { kind: "signed-out" };
      if (!origin) return { kind: "unavailable" };
      const result = await withRead(signal, (bearer, actorId) => {
        check();
        return read(origin, bearer, signal, actorId);
      }, expectedActorId);
      check();
      if (result.kind === "ready" && expectedActorId !== undefined && result.value.actorId !== expectedActorId) {
        return { kind: "unavailable" };
      }
      return result;
    });
  }

  async function readVerifiedWallet(signal: AbortSignal, expectedActorId?: string, familyId?: string) {
    const result = await execute(signal, (origin, bearer, lifetime, actorId) =>
      readCurrentCustomerWallet(origin, bearer, actorId, lifetime), expectedActorId, familyId);
    return result.kind === "ready"
      ? { kind: "ready" as const, balance: result.value, expiresAt: result.expiresAt } : result;
  }

  async function readVerifiedWalletTransactions(signal: AbortSignal, cursor?: string, expectedActorId?: string, familyId?: string) {
    signal.throwIfAborted();
    try { if (cursor !== undefined) decodeFundingHistoryCursor(cursor, 400); }
    catch { return { kind: "unavailable" } as const; }
    const result = await execute(signal, (origin, bearer, lifetime, actorId) =>
      readCurrentCustomerWalletTransactions(origin, bearer, actorId, lifetime, cursor), expectedActorId, familyId);
    return result.kind === "ready"
      ? { kind: "ready" as const, history: result.value, expiresAt: result.expiresAt } : result;
  }

  async function readOrderPayment(actorId: string, storeId: string, checkoutId: string, signal: AbortSignal, familyId?: string) {
    if (familyId !== undefined) return { kind: "signed-out" } as const;
    if (!isPublicId(storeId) || !isCustomerCheckoutId(checkoutId)) return { kind: "unavailable" } as const;
    const result = await execute(signal, (origin, bearer, lifetime) =>
      readCurrentCustomerOrderPaymentAllocation(origin, bearer, actorId, checkoutId, lifetime), actorId, familyId);
    return result.kind === "ready" && result.value.allocation && result.value.allocation.storeId !== storeId
      ? { kind: "unavailable" } as const : result;
  }
  return { readVerifiedWallet, readVerifiedWalletTransactions, readOrderPayment };
}

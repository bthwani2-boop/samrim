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
  const cutoff = performance.now() + readBudgetMs;
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const check = () => {
    if (!(performance.now() < cutoff)) deadline.abort();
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
    if (result.kind === "ready" && (!Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now())) {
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

export function readNativeFinance<T extends { actorId: string }>(
  withRead: NativeRead, caller: AbortSignal,
  read: (bearer: string, lifetime: AbortSignal, actorId: string) => Promise<T>, expectedActorId?: string,
): Promise<WalletReadResult<T>> {
  return runWalletRead(caller, async (signal, check) => {
    const result = await withRead(signal, (bearer, actorId) => {
      check();
      return read(bearer, signal, actorId);
    }, expectedActorId);
    check();
    if (result.kind === "ready" && expectedActorId !== undefined && result.value.actorId !== expectedActorId) {
      return { kind: "unavailable" };
    }
    return result;
  });
}

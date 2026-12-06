import { isCustomerCheckoutId, isPublicId } from "@bthwani/dsh";
import { isIdentitySessionContextLost } from "@bthwani/identity";
import { createBrowserWallet, decodeFundingHistoryCursor } from "@bthwani/wlt";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { runWalletRead, type WalletReadResult } from "./wallet-read-operations.ts";

type BrowserWallet = ReturnType<typeof createBrowserWallet>;
type Read<T> = (wallet: BrowserWallet, signal: AbortSignal) => Promise<{ value: T; expiresAt: number }>;

function verifiedRead<T extends { actorId: string }>(caller: AbortSignal, actor: string | undefined, familyId: string | undefined, read: Read<T>): Promise<WalletReadResult<T>> {
  return runWalletRead(caller, async (signal, check) => {
    check();
    try {
      const before = await readCustomerBrowserAdmission(signal, actor, familyId, true);
      check();
      if (!before.enabled) return { kind: "unavailable" };
      const session = before.session;
      if (!session || before.renewalRequired) return { kind: "signed-out" };
      const origins = customerBrowserOrigins();
      const receipt = await read(createBrowserWallet(origins.identity, origins.wlt, session), signal);
      check();
      return { kind: "ready", value: receipt.value, expiresAt: receipt.expiresAt, familyId: session.familyId };
    } catch (error) {
      check();
      if (isIdentitySessionContextLost(error)) return { kind: "signed-out" };
      throw error;
    }
  });
}

export async function readVerifiedWallet(signal: AbortSignal, actor?: string, familyId?: string) {
  const result = await verifiedRead(signal, actor, familyId, (wallet, lifetime) => wallet.customerBalance(lifetime));
  return result.kind === "ready"
    ? { kind: "ready" as const, balance: result.value, expiresAt: result.expiresAt, ...(result.familyId === undefined ? {} : { familyId: result.familyId }) } : result;
}

export async function readVerifiedWalletTransactions(signal: AbortSignal, cursor?: string, actor?: string, familyId?: string) {
  signal.throwIfAborted();
  try { if (cursor !== undefined) decodeFundingHistoryCursor(cursor, 400); }
  catch { return { kind: "unavailable" } as const; }
  const result = await verifiedRead(signal, actor, familyId, (wallet, lifetime) => wallet.history(lifetime, cursor));
  return result.kind === "ready"
    ? { kind: "ready" as const, history: result.value, expiresAt: result.expiresAt, ...(result.familyId === undefined ? {} : { familyId: result.familyId }) } : result;
}

export async function readOrderPayment(actorId: string, storeId: string, checkoutId: string, signal: AbortSignal, familyId?: string) {
  if (!isPublicId(storeId) || !isCustomerCheckoutId(checkoutId)) return { kind: "unavailable" } as const;
  const result = await verifiedRead(signal, actorId, familyId, (wallet, lifetime) => wallet.customerAllocation(lifetime, checkoutId));
  return result.kind === "ready" && result.value.allocation && result.value.allocation.storeId !== storeId
    ? { kind: "unavailable" } as const : result;
}

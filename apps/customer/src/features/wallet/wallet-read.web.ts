import { isCustomerCheckoutId, isPublicId } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { createBrowserWallet, decodeFundingHistoryCursor } from "@bthwani/wlt";
import { directCustomerOwnerOrigins, directCustomerSession } from "../access/customer-session-transport.web.ts";
import { runWalletRead, type WalletReadResult } from "./wallet-read-lifetime.ts";

type BrowserWallet = ReturnType<typeof createBrowserWallet>;
type Read<T> = (wallet: BrowserWallet, signal: AbortSignal) => Promise<{ value: T; expiresAt: number }>;

function identityDenied(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

function verifiedRead<T extends { actorId: string }>(caller: AbortSignal, actor: string | undefined, familyId: string | undefined, read: Read<T>): Promise<WalletReadResult<T>> {
  return runWalletRead(caller, async (signal, check) => {
    check();
    if ((actor === undefined) !== (familyId === undefined)) return { kind: "signed-out" };
    const identity = directCustomerSession();
    const expected = actor !== undefined && familyId !== undefined ? Object.freeze({ actorId: actor, familyId }) : undefined;
    try {
      const before = await identity.renew(signal, expected);
      check();
      if (!before.enabled) return { kind: "unavailable" };
      const session = before.session;
      if (!session || before.renewalRequired || session.role !== "customer" || (actor !== undefined && actor !== session.actorId) ||
          (identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0) <= Date.now()) return { kind: "signed-out" };
      const origins = directCustomerOwnerOrigins();
      const receipt = await read(createBrowserWallet(origins.identity, origins.wlt, session), signal);
      check();
      return { kind: "ready", value: receipt.value, expiresAt: receipt.expiresAt, familyId: session.familyId };
    } catch (error) {
      check();
      if (identityDenied(error)) return { kind: "signed-out" };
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

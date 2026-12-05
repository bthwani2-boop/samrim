import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";
import { createBrowserWallet, parseCustomerOrderPaymentReadback, parseCustomerWalletBalance, parseFundingHistory } from "@bthwani/wlt";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { orderPaymentQuery } from "./order-payment-selector.ts";
import { runWalletRead, type WalletReadResult } from "./wallet-read-lifetime.ts";

type Session = VerifiedIdentitySession & { familyId?: string };
type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: Session | null }>;
type BrowserWallet = ReturnType<typeof createBrowserWallet>;
type Read<T> = Readonly<{
  path: string;
  limit: number;
  parse: (value: unknown) => T;
  direct: (wallet: BrowserWallet, signal: AbortSignal) => Promise<{ value: T; expiresAt: number }>;
}>;

function expiry(session: Session | null, actor?: string) {
  return session?.role === "customer" && (actor === undefined || session.actorId === actor)
    ? identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0 : 0;
}

function identityDenied(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

// The direct path never calls the transition admission reader. Bind the
// initiating family before renewal, and observe (never renew) after WLT
// settlement. A replacement session must not be changed by a stale view.
async function directRead<T extends { actorId: string }>(
  signal: AbortSignal, check: () => void, actor: string | undefined, familyId: string | undefined, read: Read<T>,
): Promise<WalletReadResult<T>> {
  if ((actor === undefined) !== (familyId === undefined)) return { kind: "signed-out" };
  const identity = directCustomerSession();
  const expected = actor !== undefined && familyId !== undefined ? Object.freeze({ actorId: actor, familyId }) : undefined;
  try {
    const before = await identity.renew(signal, expected);
    check();
    if (!before.enabled) return { kind: "unavailable" };
    const session = before.session;
    const initial = expiry(session, actor);
    if (!session || before.renewalRequired || initial <= Date.now()) return { kind: "signed-out" };
    const family = Object.freeze({ actorId: session.actorId, familyId: session.familyId });
    const origins = directCustomerOwnerOrigins();
    let receipt: { value: T; expiresAt: number } | undefined;
    try {
      receipt = await read.direct(createBrowserWallet(origins.identity, origins.wlt, session), signal);
    } catch {
      // WLT failure alone does not establish Identity loss.
    }
    check();
    const after = await identity.observe(signal, family);
    check();
    if (!after.enabled) return { kind: "unavailable" };
    const currentExpiry = Math.min(initial, expiry(after.session, family.actorId));
    if (!(currentExpiry > Date.now()) || after.session?.familyId !== family.familyId) return { kind: "signed-out" };
    if (!receipt || receipt.value.actorId !== family.actorId) return { kind: "unavailable" };
    return { kind: "ready", value: receipt.value, expiresAt: Math.min(currentExpiry, receipt.expiresAt), familyId: family.familyId };
  } catch (error) {
    check();
    if (identityDenied(error)) return { kind: "signed-out" };
    throw error;
  }
}

// The existing isolated localhost transition retains its own current actor
// checks until the original session/consumer cutover is proven. It is never
// a fallback for the direct owner topology.
async function transitionRead<T extends { actorId: string }>(
  admission: Admission, signal: AbortSignal, check: () => void, actor: string | undefined, familyId: string | undefined, read: Read<T>,
): Promise<WalletReadResult<T>> {
  const before = await admission(signal);
  check();
  if (!before.enabled) return { kind: "unavailable" };
  const session = before.session;
  const initial = expiry(session, actor);
  if (!session || initial <= Date.now() || (actor !== undefined && session.familyId !== familyId)) return { kind: "signed-out" };
  const expected = session.actorId;
  const family = session.familyId;
  let value: T | null = null;
  try {
    const reply = await fetch(read.path, {
      method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
      headers: { "X-Customer-Context": encodeURIComponent(expected) },
    });
    try {
      check();
      if (reply.status === 200 && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
        const body = await readBoundedJSON(reply, { direction: "response", signal, maxBytes: read.limit, timeoutMs: 2000 });
        check();
        value = read.parse(body);
      }
    } finally { discardResponse(reply); }
  } catch {
    value = null;
  }
  check();
  const after = await admission(signal);
  check();
  if (!after.enabled) return { kind: "unavailable" };
  const expiresAt = Math.min(initial, expiry(after.session, expected));
  if (!(expiresAt > Date.now()) || after.session?.familyId !== family) return { kind: "signed-out" };
  return value?.actorId === expected
    ? { kind: "ready", value, expiresAt, ...(family === undefined ? {} : { familyId: family }) }
    : { kind: "unavailable" };
}

function verifiedRead<T extends { actorId: string }>(
  admission: Admission, caller: AbortSignal, actor: string | undefined, familyId: string | undefined, read: Read<T>,
): Promise<WalletReadResult<T>> {
  return runWalletRead(caller, (signal, check) => {
    check();
    return usesDirectCustomerSession()
      ? directRead(signal, check, actor, familyId, read)
      : transitionRead(admission, signal, check, actor, familyId, read);
  });
}

export async function readVerifiedWallet(admission: Admission, signal: AbortSignal, actor?: string, familyId?: string) {
  const result = await verifiedRead(admission, signal, actor, familyId, {
    path: "/api/customer-auth/wallet", limit: 4096, parse: parseCustomerWalletBalance,
    direct: (wallet, lifetime) => wallet.customerBalance(lifetime),
  });
  return result.kind === "ready"
    ? { kind: "ready" as const, balance: result.value, expiresAt: result.expiresAt, ...(result.familyId === undefined ? {} : { familyId: result.familyId }) } : result;
}

export async function readVerifiedWalletTransactions(admission: Admission, signal: AbortSignal, cursor?: string, actor?: string, familyId?: string) {
  signal.throwIfAborted();
  if (cursor !== undefined && (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{20,240}$/.test(cursor))) {
    return { kind: "unavailable" } as const;
  }
  const path = "/api/customer-auth/wallet-transactions" +
    (cursor === undefined ? "" : "?cursor=" + encodeURIComponent(cursor));
  const result = await verifiedRead(admission, signal, actor, familyId, {
    path, limit: 8192, parse: body => parseFundingHistory(body, cursor),
    direct: (wallet, lifetime) => wallet.history(lifetime, cursor),
  });
  return result.kind === "ready"
    ? { kind: "ready" as const, history: result.value, expiresAt: result.expiresAt, ...(result.familyId === undefined ? {} : { familyId: result.familyId }) } : result;
}

export async function readOrderPayment(actorId: string, storeId: string, checkoutId: string, signal: AbortSignal, familyId?: string) {
  const query = orderPaymentQuery(storeId, checkoutId);
  if (!query) return { kind: "unavailable" } as const;
  const result = await verifiedRead(readCustomerAdmission, signal, actorId, familyId, {
    path: "/api/customer-auth/wallet-order-payment" + query, limit: 4096,
    parse: body => parseCustomerOrderPaymentReadback(body, actorId, checkoutId),
    direct: (wallet, lifetime) => wallet.customerAllocation(lifetime, checkoutId),
  });
  return result.kind === "ready" && result.value.allocation && result.value.allocation.storeId !== storeId
    ? { kind: "unavailable" } as const : result;
}

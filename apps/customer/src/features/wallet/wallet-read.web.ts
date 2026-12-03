import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import type { VerifiedIdentitySession } from "@bthwani/identity";
import { parseCustomerFundingHistory, parseCustomerOrderPaymentReadback, parseCustomerWalletBalance } from "@bthwani/wlt";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { orderPaymentQuery } from "./order-payment-selector.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type Result<T> = { kind: "ready"; value: T; expiresAt: number } | { kind: "signed-out" | "unavailable" };

const readBudgetMs = 10000;

function expiry(session: VerifiedIdentitySession | null, actor?: string) {
  return session?.role === "customer" && (actor === undefined || session.actorId === actor)
    ? Date.parse(session.sessionExpiresAt) : 0;
}

// One verified actor and one monotonic budget own the entire read, including
// the same-origin request. Identity, not financial refusal, establishes loss.
async function verifiedRead<T extends { actorId: string }>(
  admission: Admission, caller: AbortSignal, actor: string | undefined,
  path: string, limit: number, parse: (value: unknown) => T,
): Promise<Result<T>> {
  caller.throwIfAborted();
  const cutoff = performance.now() + readBudgetMs;
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const check = () => {
    if (performance.now() >= cutoff) deadline.abort();
    signal.throwIfAborted();
  };
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), readBudgetMs);

  async function read(): Promise<Result<T>> {
    check();
    const before = await admission(signal);
    check();
    if (!before.enabled) return { kind: "unavailable" };
    const session = before.session;
    const initial = expiry(session, actor);
    if (!session || !(initial > Date.now())) return { kind: "signed-out" };

    const expected = session.actorId;
    let value: T | null = null;
    try {
      check();
      const reply = await fetch(path, {
        method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
        headers: { "X-Customer-Context": encodeURIComponent(expected) },
      });
      try {
        check();
        if (reply.status === 200 && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
          const body = await readBoundedJSON(reply, { direction: "response", signal, maxBytes: limit, timeoutMs: 2000 });
          check();
          value = parse(body);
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
    if (!(expiresAt > Date.now())) return { kind: "signed-out" };
    return value?.actorId === expected ? { kind: "ready", value, expiresAt } : { kind: "unavailable" };
  }

  try {
    const result = await Promise.race([read(), stopped]);
    check();
    return result;
  } catch {
    caller.throwIfAborted();
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}

export async function readVerifiedWallet(admission: Admission, signal: AbortSignal, actor?: string) {
  const result = await verifiedRead(admission, signal, actor, "/api/customer-auth/wallet", 4096, parseCustomerWalletBalance);
  return result.kind === "ready"
    ? { kind: "ready" as const, balance: result.value, expiresAt: result.expiresAt } : result;
}

export async function readVerifiedWalletTransactions(admission: Admission, signal: AbortSignal, cursor?: string, actor?: string) {
  signal.throwIfAborted();
  if (cursor !== undefined && (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{20,240}$/.test(cursor))) {
    return { kind: "unavailable" } as const;
  }
  const path = "/api/customer-auth/wallet-transactions" +
    (cursor === undefined ? "" : "?cursor=" + encodeURIComponent(cursor));
  const result = await verifiedRead(admission, signal, actor, path, 8192, body => parseCustomerFundingHistory(body, cursor));
  return result.kind === "ready"
    ? { kind: "ready" as const, history: result.value, expiresAt: result.expiresAt } : result;
}

export async function readOrderPayment(actorId: string, storeId: string, checkoutId: string, signal: AbortSignal) {
  const query = orderPaymentQuery(storeId, checkoutId);
  if (!query) return { kind: "unavailable" } as const;
  const result = await verifiedRead(readCustomerAdmission, signal, actorId,
    `/api/customer-auth/wallet-order-payment${query}`, 4096, body => parseCustomerOrderPaymentReadback(body, actorId, checkoutId));
  return result.kind === "ready" && result.value.allocation && result.value.allocation.storeId !== storeId
    ? { kind: "unavailable" } as const : result;
}

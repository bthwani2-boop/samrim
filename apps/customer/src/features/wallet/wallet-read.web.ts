import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import type { VerifiedIdentitySession } from "@bthwani/identity";
import { parseCustomerFundingHistory, parseCustomerWalletBalance } from "@bthwani/wlt";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type Result<T> = { kind: "ready"; value: T; expiresAt: number } | { kind: "signed-out" | "unavailable" };

function expiry(session: VerifiedIdentitySession | null, actor?: string) {
  return session?.role === "customer" && (actor === undefined || session.actorId === actor)
    ? Date.parse(session.sessionExpiresAt) : 0;
}

// Only Identity can establish session loss. A failed or mismatched financial
// exchange is unavailable, even if the cookie boundary returned a denial.
async function verifiedRead<T extends { actorId: string }>(
  admission: Admission, signal: AbortSignal, actor: string | undefined,
  path: string, limit: number, parse: (value: unknown) => T,
): Promise<Result<T>> {
  signal.throwIfAborted();
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  let interrupt: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(lifetime.reason);
    lifetime.addEventListener("abort", interrupt, { once: true });
  });
  async function read(): Promise<Result<T>> {
    lifetime.throwIfAborted();
    const before = await admission(lifetime);
    lifetime.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" };
    const session = before.session;
    const initial = expiry(session, actor);
    if (!session || !(initial > Date.now())) return { kind: "signed-out" };

    let value: T | null = null;
    try {
      const reply = await fetch(path, {
        method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
      });
      try {
        lifetime.throwIfAborted();
        if (reply.status === 200 && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
          const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: limit, timeoutMs: 2000 });
          value = parse(body);
        }
      } finally { discardResponse(reply); }
    } catch {
      value = null;
    }
    lifetime.throwIfAborted();
    const after = await admission(lifetime);
    lifetime.throwIfAborted();
    if (!after.enabled) return { kind: "unavailable" };
    const expiresAt = Math.min(initial, expiry(after.session, session.actorId));
    if (!(expiresAt > Date.now())) return { kind: "signed-out" };
    return value?.actorId === session.actorId ? { kind: "ready", value, expiresAt } : { kind: "unavailable" };
  }
  try {
    return await Promise.race([read(), stopped]);
  } catch {
    signal.throwIfAborted();
    return { kind: "unavailable" };
  } finally {
    if (interrupt) lifetime.removeEventListener("abort", interrupt);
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

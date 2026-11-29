import type { VerifiedIdentitySession } from "@bthwani/identity";
import { parseCustomerFundingHistory, parseCustomerWalletBalance } from "@bthwani/wlt";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type Result<T> = { kind: "ready"; value: T; expiresAt: number } | { kind: "signed-out" | "unavailable" };

function expiry(session: VerifiedIdentitySession | null, actor?: string) {
  return session?.role === "customer" && (actor === undefined || session.actorId === actor)
    ? Date.parse(session.sessionExpiresAt) : 0;
}

// The browser cannot see the HttpOnly bearer. Admit a private, exact BFF
// outcome; verify the same Customer before and after successful owner reads.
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

    const reply = await fetch(path, {
      method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
    });
    try {
      lifetime.throwIfAborted();
      if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") return { kind: "unavailable" };
      if (reply.status === 401 || reply.status === 403) {
        // Only the canonical BFF envelope can establish a denial. A gateway,
        // malformed response or unrelated error cannot establish sign-out.
        const error = reply.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN";
        const receipt = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: 256, timeoutMs: 2000, expectedDocument: JSON.stringify({ error }) });
        lifetime.throwIfAborted();
        return { kind: receipt === null ? "unavailable" : "signed-out" };
      }
      if (reply.status !== 200) return { kind: "unavailable" };
      const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: limit, timeoutMs: 2000 });
      lifetime.throwIfAborted();
      const value = parse(body);
      const after = await admission(lifetime);
      lifetime.throwIfAborted();
      const expiresAt = Math.min(initial, expiry(after.session, session.actorId));
      if (!after.enabled || value.actorId !== session.actorId || !(expiresAt > Date.now())) return { kind: "signed-out" };
      return { kind: "ready", value, expiresAt };
    } finally {
      discardResponse(reply);
    }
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

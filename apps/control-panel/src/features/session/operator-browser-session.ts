import { decodeHTTPText, discardResponse, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { type IdentityOperatorPermission, identityOperatorPermissions, isIdentityActorId, parseVerifiedIdentitySession } from "@bthwani/identity";

// Cookies are shared by tabs at this origin. Hold the exclusive lock until
// the request settles, including its Set-Cookie processing.
export async function withOperatorBrowserSession<T>(action: () => Promise<T>): Promise<T> {
  if (!navigator.locks) throw new Error("تعذر تنسيق جلسة المشغّل بين تبويبات المتصفح.");
  return navigator.locks.request("bthwani-operator-session", { mode: "exclusive", signal: AbortSignal.timeout(20_000) }, action);
}

type OperatorSession = Readonly<{
  actorId: string;
  sessionExpiresAt: string;
  grants: readonly IdentityOperatorPermission[];
  originalOperator: boolean;
}>;

function unavailable(): never {
  throw new Error("تعذر تأكيد جلسة المشغّل لدى Identity.");
}

function admitPrivateHeaders(headers: Headers): void {
  const directives = headers.get("Cache-Control")?.split(",").map(value => value.trim().toLowerCase());
  if (!directives?.includes("no-store") || directives.some(value => !["private", "no-store", "max-age=0"].includes(value))) unavailable();
}

async function requestSession<T>(method: "GET" | "POST", admit: (response: Response, signal: AbortSignal, expiresAt: number) => Promise<T>): Promise<T> {
  const expiresAt = performance.now() + 45_000;
  const signal = AbortSignal.timeout(45_000);
  const reply = await fetch("/api/auth/session", {
    method, credentials: "same-origin", cache: "no-store", redirect: "error", signal,
  });
  try {
    if (reply.redirected || signal.aborted || !(performance.now() < expiresAt)) unavailable();
    const result = await admit(reply, signal, expiresAt);
    if (signal.aborted || !(performance.now() < expiresAt)) unavailable();
    return result;
  } finally {
    discardResponse(reply);
  }
}

// Caller owns the exclusive browser session lock. The endpoint can renew
// cookies, so every reader admits its receipt within that lock.
export async function readLockedOperatorBrowserSession(): Promise<OperatorSession | null> {
  return requestSession("GET", async (reply, signal, expiresAt) => {
    if (reply.status !== 200 && reply.status !== 401) unavailable();
    const value: unknown = await readBoundedBody(reply, {
      mode: "json", maxBytes: 4096, timeoutMs: 5000, signal, expiresAt,
      allowEncoded: true, admitHeaders: admitPrivateHeaders,
    }, bytes => parseJSONDocument(decodeHTTPText(bytes)));
    if (!value || typeof value !== "object" || Array.isArray(value)) unavailable();
    const body = value as Record<string, unknown>;
    if (reply.status === 401) {
      if (Object.keys(body).length === 1 && body.code === "UNAUTHORIZED") return null;
      unavailable();
    }
    if (Object.keys(body).length !== 6 || body.authenticated !== true || body.role !== "operator" ||
        typeof body.originalOperator !== "boolean" || !Array.isArray(body.grants)) unavailable();
    const principal = parseVerifiedIdentitySession({
      actorId: body.actorId, role: body.role, sessionExpiresAt: body.sessionExpiresAt,
    });
    const grants = body.grants as unknown[];
    if (new Set(grants).size !== grants.length ||
        !grants.every(grant => identityOperatorPermissions.some(permission => permission === grant))) unavailable();
    return { actorId: principal.actorId, sessionExpiresAt: principal.sessionExpiresAt,
      grants: grants as IdentityOperatorPermission[], originalOperator: body.originalOperator };
  });
}

// Only canonical denial, a different verified actor or an admitted empty
// logout receipt settles the view. Unknown responses never authorize replay.
export async function endOperatorBrowserSession(expectedActorId: string): Promise<"settled" | "unconfirmed"> {
  if (!isIdentityActorId(expectedActorId)) return "unconfirmed";
  try {
    return await withOperatorBrowserSession<"settled" | "unconfirmed">(async () => {
      const current = await readLockedOperatorBrowserSession();
      if (!current || current.actorId !== expectedActorId) return "settled";
      await requestSession("POST", async (reply, signal, expiresAt) => {
        if (reply.status !== 204) unavailable();
        await readBoundedBody(reply, { mode: "empty", maxBytes: 0, timeoutMs: 5000, signal, expiresAt,
          canonicalEmptyLength: true, requireNullBody: true, admitHeaders: admitPrivateHeaders }, () => undefined);
      });
      return "settled";
    });
  } catch {
    return "unconfirmed";
  }
}

const channelName = "bthwani-operator-session";
export function notifyOperatorSessionChanged(): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(channelName);
    try { channel.postMessage("changed"); } finally { channel.close(); }
  } catch { /* Visibility and periodic owner verification remain authoritative. */ }
}

export function subscribeOperatorSessionChanged(onChange: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  try {
    const channel = new BroadcastChannel(channelName);
    channel.onmessage = event => { if (event.data === "changed") onChange(); };
    return () => channel.close();
  } catch { return () => {}; }
}

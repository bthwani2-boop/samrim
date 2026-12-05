import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import {
  createBrowserIdentitySession, IdentityClientError, isIdentityActorId, isolatedIdentityBrowserOrigins, issueCustomerPhoneChallenge, parseVerifiedIdentitySession, type VerifiedIdentitySession,
} from "@bthwani/identity";

type State = { enabled: boolean; session: (VerifiedIdentitySession & { familyId?: string }) | null };

export function usesDirectCustomerSession() {
  return /^http:\/\/customer\.bthwani\.localhost:[1-9][0-9]{0,4}$/.test(globalThis.location?.origin ?? "");
}

export function directCustomerOwnerOrigins() {
  // These are the native development forwards for the admitted browser alias.
  // Enablement and origin admission stay with the running owners.
  return {
    identity: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
    dsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
    wlt: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? "http://wlt.bthwani.localhost:3213",
  };
}

export function directCustomerSession() {
  const identity = createBrowserIdentitySession(directCustomerOwnerOrigins().identity, "customer");
  if (!identity.configured()) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  return identity;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  return value as Record<string, unknown>;
}
function customer(value: unknown): VerifiedIdentitySession {
  const result = parseVerifiedIdentitySession(value);
  if (result.role !== "customer") throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  return result;
}
async function webRequest(method: "GET" | "POST" | "DELETE", status: number, signal: AbortSignal, data?: object, expectedActorId?: string) {
  const mutation = method !== "GET";
  const invalid = () => new IdentityClientError(502, mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
  const interrupted = () => new IdentityClientError(0, mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_NETWORK_UNAVAILABLE");
  signal.throwIfAborted();
  // Dispatched credential changes retain the existing exclusive browser lock
  // until settlement or timeout, even when their initiating view disappears.
  const budget = new AbortController();
  const cutoff = performance.now() + 15000;
  const lifetime = mutation ? budget.signal : AbortSignal.any([signal, budget.signal]);
  const current = () => {
    if (performance.now() >= cutoff) budget.abort();
    if (lifetime.aborted) throw interrupted();
  };
  const timer = setTimeout(() => budget.abort(), 15000);
  let reply: Response | undefined;
  let stop!: () => void;
  const stopped = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined);
    lifetime.addEventListener("abort", stop, { once: true });
  });
  try {
    current();
    try {
      const pending = fetch("/api/customer-auth", {
        method, signal: lifetime, credentials: "same-origin", redirect: "error", cache: "no-store",
        headers: {
          ...(data === undefined ? {} : { "Content-Type": "application/json" }),
          ...(expectedActorId === undefined ? {} : { "X-Customer-Context": encodeURIComponent(expectedActorId) }),
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }).then(response => {
        if (lifetime.aborted || performance.now() >= cutoff) {
          discardResponse(response);
          current();
        }
        return response;
      });
      reply = await Promise.race([pending, stopped]);
    } catch { throw interrupted(); }
    current();
    if (!reply) throw interrupted();
    if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store" ||
      (reply.ok && reply.status !== status)) throw invalid();
    if (reply.status === 204) {
      if (status !== 204 || reply.body !== null || ![null, "0"].includes(reply.headers.get("Content-Length")) ||
        reply.headers.has("Transfer-Encoding")) throw invalid();
      current();
      return undefined;
    }
    if (mutation && reply.status >= 500) throw invalid();
    const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: 16384, timeoutMs: 2000 });
    current();
    if (body === null) throw invalid();
    if (!reply.ok) {
      const value = record(body);
      if (Object.keys(value).length !== 1 || typeof value.code !== "string" || !/^[A-Z0-9_]{1,64}$/.test(value.code)) throw invalid();
      throw new IdentityClientError(reply.status, value.code, reply.headers.get("Retry-After"));
    }
    return body;
  } catch (cause) {
    current();
    throw cause;
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener("abort", stop);
    if (reply) discardResponse(reply);
  }
}
function parseState(value: unknown): State & { renewalRequired: boolean } {
  const body = record(value);
  if (Object.keys(body).length !== 3 || typeof body.enabled !== "boolean" ||
    typeof body.renewalRequired !== "boolean" || !Object.hasOwn(body, "session") ||
    (!body.enabled && (body.session !== null || body.renewalRequired))) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  return { enabled: body.enabled, session: body.session === null ? null : customer(body.session), renewalRequired: body.renewalRequired };
}

// Browser Web Locks serialize credential-changing calls across same-origin tabs.
// An unsupported browser must not silently perform overlapping credential rotations.
async function webSerial<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  return navigator.locks.request("bthwani.customer.session", { mode: "exclusive", signal }, async () => {
    signal.throwIfAborted();
    const result = await run();
    signal.throwIfAborted();
    return result;
  });
}

export async function readCustomerAdmission(signal: AbortSignal): Promise<State> {
  if (usesDirectCustomerSession()) {
    const { enabled, session } = await directCustomerSession().renew(signal);
    return { enabled, session };
  }
  return webSerial(signal, async () => {
    let state = parseState(await webRequest("GET", 200, signal));
    if (state.renewalRequired) {
      const expected = state.session?.actorId;
      state = parseState(await webRequest("POST", 200, signal, { refresh: true }, expected));
      if (expected !== undefined && state.session !== null && state.session.actorId !== expected) {
        throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
      }
    }
    if (state.renewalRequired) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    return { enabled: state.enabled, session: state.session };
  });
}
export async function requestCustomerCode(phone: string, signal: AbortSignal): Promise<string> {
  if (usesDirectCustomerSession()) return directCustomerSession().requestCode(phone, signal);
  return webSerial(signal, async () => {
    const origins = isolatedIdentityBrowserOrigins(globalThis.location?.origin, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN);
    if (!origins) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    const state = parseState(await webRequest("GET", 200, signal));
    if (!state.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    if (state.session !== null || state.renewalRequired) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
    signal.throwIfAborted();
    // The existing exclusive session lock stays held until the anonymous owner
    // command settles; the original SDK supplies its own bounded deadline.
    return issueCustomerPhoneChallenge(origins.identity, phone);
  });
}
export async function verifyCustomerCode(ticket: string, code: string, signal: AbortSignal): Promise<VerifiedIdentitySession> {
  if (usesDirectCustomerSession()) return directCustomerSession().verify(ticket, code, signal);
  return webSerial(signal, async () => {
    const value = await webRequest("POST", 200, signal, { ticket, code });
    try {
      const result = record(value);
      if (Object.keys(result).length !== 1 || !Object.hasOwn(result, "session")) throw new Error();
      return customer(result.session);
    } catch { throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN"); }
  });
}
export async function signOutCustomer(signal: AbortSignal, expectedActorId: string, expectedFamilyId?: string): Promise<void> {
  if (!isIdentityActorId(expectedActorId)) throw new IdentityClientError(409, "CUSTOMER_CONTEXT_CHANGED");
  if (usesDirectCustomerSession()) {
    if (!expectedFamilyId) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    return directCustomerSession().leave(signal, { actorId: expectedActorId, familyId: expectedFamilyId });
  }
  await webSerial(signal, () => webRequest("DELETE", 204, signal, undefined, expectedActorId));
}

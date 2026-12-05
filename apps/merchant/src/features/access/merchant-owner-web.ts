import { DshPublicError, isIsolatedDshOrigin, isPublicId, MerchantStandingError, parseMerchantStoreProfile, readBrowserMerchantDSHStanding, standingFrom } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { createBrowserIdentitySession, IdentityClientError, isIdentityActorId, isolatedIdentityBrowserOrigins, issueCustomerPhoneChallenge, parseVerifiedIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";
import { createBrowserMerchantAgreement, WltReadError } from "@bthwani/wlt";
import { verifyMerchantPublicLink } from "../stores/merchant-public-link-proof.ts";
import type { MerchantSession } from "./entry-access.ts";

export function usesDirectMerchantSession() {
  return /^http:\/\/merchant\.bthwani\.localhost:/.test(globalThis.location?.origin ?? "");
}
export function directMerchantOrigins() {
  return {
    identity: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
    dsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
    wlt: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? "http://wlt.bthwani.localhost:3213",
  };
}
function directIdentity() { return createBrowserIdentitySession(directMerchantOrigins().identity, "merchant"); }

/** Financial consumers share the exact already-admitted workspace session.
 * The public WLT SDK owns the grant, request and receipt semantics. */
export function directMerchantAgreement(actorId: string, session?: MerchantSession) {
  if (!usesDirectMerchantSession() || !session?.familyId || session.actorId !== actorId || session.role !== "merchant") {
    throw new WltReadError(401);
  }
  const { identity, wlt } = directMerchantOrigins();
  return createBrowserMerchantAgreement(identity, wlt, { ...session, familyId: session.familyId });
}

const requestBudgetMs = 20000;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type OwnerRequest = Readonly<{
  query: URLSearchParams;
  actorId: string;
  method: Exclude<Method, "DELETE">;
  signal: AbortSignal;
  change?: unknown;
  acceptedStatuses?: readonly number[];
  byteLimit?: number;
  admit?: () => boolean;
}>;
type Document = Record<string, unknown>;
type State = { enabled: boolean; session: VerifiedIdentitySession | null; renewalRequired: boolean };

function document(value: unknown): Document | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Document : null;
}
function exact(value: Document, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function merchant(value: unknown): VerifiedIdentitySession {
  const session = parseVerifiedIdentitySession(value);
  if (session.role !== "merchant") throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  return session;
}
function parseState(value: Document): State {
  if (!exact(value, ["enabled", "session", "renewalRequired"]) ||
      typeof value.enabled !== "boolean" || typeof value.renewalRequired !== "boolean" ||
      (!value.enabled && (value.session !== null || value.renewalRequired))) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  return { enabled: value.enabled, session: value.session === null ? null : merchant(value.session), renewalRequired: value.renewalRequired };
}

// Credential-changing calls are exclusive across same-origin tabs. Business
// reads/writes hold shared locks; they cannot overlap credential replacement.
async function browserLock<T>(signal: AbortSignal, mode: "exclusive" | "shared", run: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  return navigator.locks.request("bthwani.merchant.session", { mode, signal }, async () => {
    signal.throwIfAborted();
    return run();
  });
}
async function request(method: Method, query: string, encodedActor: string | undefined, data: string | undefined,
  statuses: readonly number[], byteLimit: number, signal: AbortSignal, auth = false): Promise<{ status: number; document: Document }> {
  const writing = method !== "GET";
  const error = (status: number, code: string, retryAfter?: string | null) =>
    auth ? new IdentityClientError(status, code, retryAfter) : new DshPublicError(status, code);
  const invalid = () => error(502, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
  const stale = () => error(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
  if (signal.aborted) throw stale();
  const budget = new AbortController();
  const cutoff = performance.now() + requestBudgetMs;
  const expire = () => budget.abort();
  const lifetime = auth && writing ? budget.signal : AbortSignal.any([signal, budget.signal]);
  const timer = setTimeout(expire, requestBudgetMs);
  let reply: Response | null = null;
  let stop!: () => void;
  const interrupted = new Promise<null>(resolve => { stop = () => resolve(null); });
  lifetime.addEventListener("abort", stop, { once: true });
  const current = () => {
    if (signal.aborted && !(auth && writing)) throw stale();
    if (!budget.signal.aborted && performance.now() >= cutoff) expire();
    if (budget.signal.aborted) throw error(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_NETWORK_UNAVAILABLE");
  };
  try {
    current();
    try {
      const pending = fetch("/api/admission" + (query ? "?" + query : ""), {
        method, signal: lifetime, credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { ...(encodedActor === undefined ? {} : { "X-Merchant-Context": encodedActor }),
          ...(data === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(data === undefined ? {} : { body: data }),
      }).then(response => {
        if (lifetime.aborted) { discardResponse(response); return null; }
        return response;
      });
      reply = await Promise.race([pending, interrupted]);
    } catch {
      current();
      throw error(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_NETWORK_UNAVAILABLE");
    }
    current();
    if (!reply) throw error(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_NETWORK_UNAVAILABLE");
    if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store" ||
        (reply.ok && !statuses.includes(reply.status))) throw invalid();
    if (reply.status === 204) {
      if (method !== "DELETE" || reply.body !== null || ![null, "0"].includes(reply.headers.get("Content-Length")) ||
          reply.headers.has("Transfer-Encoding")) throw invalid();
      if (signal.aborted) throw stale();
      return { status: 204, document: {} };
    }
    const value = document(await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: reply.ok ? byteLimit : 4096, timeoutMs: 5000 }));
    current();
    if (signal.aborted) throw stale();
    if (!reply.ok) {
      const code = value && exact(value, ["code"]) && typeof value.code === "string" && /^[A-Z0-9_]{1,64}$/u.test(value.code) ? value.code : null;
      throw error(reply.status, writing && (reply.status >= 500 || !code) ? "OPERATION_RESULT_UNKNOWN" : code ?? "OWNER_UNAVAILABLE",
        reply.headers.get("Retry-After"));
    }
    if (!value) throw invalid();
    return { status: reply.status, document: value };
  } catch (failure) {
    // A body read or parser may reject before returning control to current().
    // Do not publish a concrete owner decision past the dispatch lifetime.
    current();
    throw failure;
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener("abort", stop);
    if (reply) discardResponse(reply);
  }
}

export async function requestMerchantOwnerDocument({
  query, actorId, method, signal, change, acceptedStatuses = [200], byteLimit = 64 * 1024, admit,
}: OwnerRequest): Promise<{ status: number; document: Document }> {
  if (usesDirectMerchantSession()) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
  const encodedActor = encodeURIComponent(actorId);
  // Capture the wire request before waiting for another tab's credential change.
  const selector = query.toString();
  const data = change === undefined ? undefined : JSON.stringify(change);
  const statuses = [...acceptedStatuses];
  return browserLock(signal, "shared", () => {
    if (admit && !admit()) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    return request(method, selector, encodedActor, data, statuses, byteLimit, signal);
  });
}
export async function readBrowserAdmission(signal: AbortSignal): Promise<{ enabled: boolean; session: MerchantSession | null }> {
  if (usesDirectMerchantSession()) {
    const identity = directIdentity();
    if (!identity.configured()) return { enabled: false, session: null };
    const state = await identity.renew(signal);
    if (!state.session && state.renewalRequired) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
    return { enabled: state.enabled, session: state.session };
  }
  return browserLock(signal, "exclusive", async () => {
    let state = parseState((await request("GET", "", undefined, undefined, [200], 4096, signal, true)).document);
    if (state.renewalRequired) state = parseState((await request("POST", "", undefined, '{"refresh":true}', [200], 4096, signal, true)).document);
    if (state.renewalRequired) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    return { enabled: state.enabled, session: state.session };
  });
}
// The protected profile operation remains on the existing transition
// transport. Public visibility never traverses that transport.
function requireProfileScope(storeId: string, actorId: string) {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
}
async function profileWithinLock(storeId: string, actorId: string, signal: AbortSignal) {
  if (usesDirectMerchantSession()) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  requireProfileScope(storeId, actorId);
  const { document: value } = await request("GET", new URLSearchParams({ profile: storeId }).toString(),
    encodeURIComponent(actorId), undefined, [200], 16 * 1024, signal);
  if (!exact(value, ["profile"])) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return parseMerchantStoreProfile(value.profile, storeId, actorId);
}
export async function readBrowserStoreProfile(storeId: string, actorId: string, signal: AbortSignal) {
  requireProfileScope(storeId, actorId);
  return browserLock(signal, "shared", () => profileWithinLock(storeId, actorId, signal));
}
export async function readBrowserMerchantPublicLink(scope: Parameters<typeof verifyMerchantPublicLink>[0], signal: AbortSignal) {
  requireProfileScope(scope.storeId, scope.actorId);
  // The public SDK and existing protected profile use the same configured
  // owner. Do not permit an input scope to select an alternate destination.
  if (!isIsolatedDshOrigin(scope.dshOrigin, "local") ||
      scope.dshOrigin !== process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN ||
      new URL(scope.dshOrigin).hostname === "10.0.2.2") throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  return browserLock(signal, "shared", () => verifyMerchantPublicLink(scope, profileWithinLock, signal));
}

export async function readBrowserStanding(actorId: string, signal: AbortSignal, session?: MerchantSession) {
  if (usesDirectMerchantSession()) {
    if (!session?.familyId || session.actorId !== actorId) throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
    const { identity, dsh } = directMerchantOrigins();
    return (await readBrowserMerchantDSHStanding(identity, dsh, { ...session, familyId: session.familyId }, signal)).value;
  }
  try {
    const { document: value } = await requestMerchantOwnerDocument({
      query: new URLSearchParams({ stores: "mine" }), actorId, method: "GET", signal, byteLimit: 262144,
    });
    if (!exact(value, ["standing"])) throw new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
    const standing = standingFrom(value.standing);
    if (standing.actorId !== actorId) throw new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
    return standing;
  } catch (error) {
    if (error instanceof DshPublicError && ["UNAUTHORIZED", "FORBIDDEN"].includes(error.code)) throw new IdentityClientError(error.status, error.code);
    if (error instanceof DshPublicError) throw new MerchantStandingError(error.status, error.code);
    throw error;
  }
}
export async function requestBrowserAdmissionCode(phone: string, signal: AbortSignal) {
  if (usesDirectMerchantSession()) return directIdentity().requestCode(phone, signal);
  return browserLock(signal, "exclusive", async () => {
    const origins = isolatedIdentityBrowserOrigins(globalThis.location?.origin, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN);
    if (!origins) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    const state = parseState((await request("GET", "", undefined, undefined, [200], 4096, signal, true)).document);
    if (!state.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    if (state.session !== null || state.renewalRequired) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
    signal.throwIfAborted();
    const ticket = await issueCustomerPhoneChallenge(origins.identity, phone);
    if (signal.aborted) throw new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
    return ticket;
  });
}
export async function submitBrowserAdmissionCode(ticket: string, code: string, signal: AbortSignal): Promise<MerchantSession> {
  if (usesDirectMerchantSession()) return directIdentity().verify(ticket, code, signal);
  return browserLock(signal, "exclusive", async () => {
    const { document: value } = await request("POST", "", undefined, JSON.stringify({ ticket, code }), [200], 4096, signal, true);
    try {
      if (!exact(value, ["session"])) throw new Error();
      return merchant(value.session);
    } catch { throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN"); }
  });
}
export async function signOutBrowserAdmission(signal: AbortSignal, expectedActorId: string | null, familyId?: string): Promise<void> {
  if (usesDirectMerchantSession()) {
    if (expectedActorId === null && familyId === undefined) return directIdentity().leave(signal, null);
    if (expectedActorId === null || familyId === undefined) throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
    return directIdentity().leave(signal, { actorId: expectedActorId, familyId });
  }
  if (expectedActorId !== null && !isIdentityActorId(expectedActorId)) throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
  const query = expectedActorId === null ? "recovery=installed" : "";
  const encodedActor = expectedActorId === null ? undefined : encodeURIComponent(expectedActorId);
  await browserLock(signal, "exclusive", () => request("DELETE", query, encodedActor, undefined, [204], 4096, signal, true));
}

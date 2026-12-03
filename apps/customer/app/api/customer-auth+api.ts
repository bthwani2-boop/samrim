import { readBoundedBody, readBoundedJSON } from "@bthwani/http-json";
import {
  confirmIdentityRevocation, encodeIsolatedIdentityCookieCredential, establishPersistentIdentitySession, IdentityClientError, isIdentitySessionDenied, issueCustomerPhoneChallenge,
  revokePersistentIdentitySession, revokeVerifiedIdentitySession,
  rotatePersistentIdentitySession, type VerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";
import {
  type CustomerCookies, customerCookieName, customerRefreshCookieName, readCustomerCookies,
} from "../../src/features/access/customer-session-cookie.ts";

import { type CustomerWebConfig as Config, customerWebConfig as config, readCurrentCustomer as current, readCustomerContext, trustedCustomerRequest } from "../../src/features/access/customer-web-boundary.ts";

type Grant = Readonly<{ refreshToken: string; refreshExpiresAt: string }>;
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const state = (enabled: boolean, session: VerifiedIdentitySession | null, renewalRequired = false) =>
  ({ enabled, session, renewalRequired });
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) => json({ code }, status);

function lifetime(expiry: string): number {
  return Math.max(0, Math.floor((Date.parse(expiry) - Date.now()) / 1000));
}
function cookie(name: string, value: string, seconds: number): string {
  return name + "=" + value + "; Path=/api/customer-auth; HttpOnly; SameSite=Strict; Max-Age=" + seconds;
}
function credentials(target: Config, response: Response, session?: VerifiedIdentitySession, bearer = "", grant?: Grant): Response {
  response.headers.append("Set-Cookie", cookie(customerCookieName(target.owner), session && bearer ? encodeIsolatedIdentityCookieCredential(target.owner, bearer, session.actorId) : "", session ? lifetime(session.sessionExpiresAt) : 0));
  response.headers.append("Set-Cookie", cookie(customerRefreshCookieName(target.owner), session && grant ? encodeIsolatedIdentityCookieCredential(target.owner, grant.refreshToken, session.actorId) : "",
    grant ? lifetime(grant.refreshExpiresAt) : 0));
  return response;
}
function ownerFailure(cause: unknown): Response {
  if (cause instanceof IdentityClientError && cause.status >= 400 && cause.status < 500) {
    const response = error(cause.code, cause.status);
    if (cause.retryAfterSeconds !== undefined) response.headers.set("Retry-After", String(cause.retryAfterSeconds));
    return response;
  }
  return error("OWNER_UNAVAILABLE", 503);
}
async function cleanup(owner: string, bearer: string, refresh?: string): Promise<void> {
  if (refresh) await revokePersistentIdentitySession(owner, refresh, AbortSignal.timeout(2000)).catch(() => undefined);
  await revokeVerifiedIdentitySession(owner, bearer, AbortSignal.timeout(2000)).catch(() => undefined);
}
function receipt(target: Config, session: VerifiedIdentitySession, bearer: string, grant: Grant, login: boolean): Response {
  const seconds = lifetime(session.sessionExpiresAt);
  if (seconds <= 0 || lifetime(grant.refreshExpiresAt) <= 0) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  return credentials(target, json(login ? { session } : state(true, session)), session, bearer, grant);
}

// GET observes only; it never rotates, enrolls or revokes a credential.
export async function GET(request: Request): Promise<Response> {
  const target = config();
  if (!target) return json(state(false, null));
  if (!trustedCustomerRequest(request, target, "GET", "/api/customer-auth")) return error("FORBIDDEN", 403);
  const saved = readCustomerCookies(request, target.owner);
  if (!saved) return error("INVALID_REQUEST", 400);
  if (!saved.access) return json(state(true, null, Boolean(saved.refresh)));
  try {
    const session = await current(target, saved.access, request.signal, saved.actorId);
    return json(state(true, session, Boolean(saved.refresh) && lifetime(session.sessionExpiresAt) <= 120));
  } catch (cause) {
    if (isIdentitySessionDenied(cause)) return json(state(true, null, true));
    return ownerFailure(cause);
  }
}

async function renew(target: Config, saved: CustomerCookies, signal: AbortSignal, expectedActorId: string | null): Promise<Response> {
  if (expectedActorId !== null && saved.actorId !== null && saved.actorId !== expectedActorId) return error("CUSTOMER_CONTEXT_CHANGED", 409);
  let before: VerifiedIdentitySession | null = null;
  if (saved.access) {
    try { before = await current(target, saved.access, signal, saved.actorId); }
    catch (cause) { if (!isIdentitySessionDenied(cause)) throw cause; }
  }
  if (expectedActorId !== null && before !== null && before.actorId !== expectedActorId) return error("CUSTOMER_CONTEXT_CHANGED", 409);
  if (!saved.refresh) {
    if (expectedActorId !== null && before === null) return error("CUSTOMER_CONTEXT_CHANGED", 409);
    return before ? json(state(true, before)) : credentials(target, json(state(true, null)));
  }
  if (before && lifetime(before.sessionExpiresAt) > 120) return json(state(true, before));
  const actor = saved.actorId ?? before?.actorId ?? expectedActorId;
  if (!actor) return error("CUSTOMER_CONTEXT_CHANGED", 409);
  signal.throwIfAborted();
  let rotated: Awaited<ReturnType<typeof rotatePersistentIdentitySession>>;
  try { rotated = await rotatePersistentIdentitySession(target.owner, saved.refresh, undefined, {actorId: actor, role: "customer"}); }
  catch (cause) {
    if (cause instanceof IdentityClientError && cause.code === "SESSION_CONTEXT_CHANGED") return error("CUSTOMER_CONTEXT_CHANGED", 409);
    if (isIdentitySessionDenied(cause)) return credentials(target, json(state(true, null)));
    throw cause;
  }
  try {
    const verified = await current(target, rotated.accessToken, signal, actor);
    return receipt(target, verified, rotated.accessToken, rotated, false);
  } catch (cause) {
    await cleanup(target.owner, rotated.accessToken, rotated.refreshToken);
    return credentials(target, ownerFailure(cause));
  }
}

export async function POST(request: Request): Promise<Response> {
  const target = config();
  if (!target) return error("OWNER_UNAVAILABLE", 503);
  if (!trustedCustomerRequest(request, target, "POST", "/api/customer-auth")) return error("FORBIDDEN", 403);
  const saved = readCustomerCookies(request, target.owner);
  if (!saved) return error("INVALID_REQUEST", 400);
  const parsed = await readBoundedJSON(request, { direction: "request", signal: request.signal, maxBytes: 512, timeoutMs: 2000 });
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return error("INVALID_REQUEST", 400);
  const body = parsed as Record<string, unknown>;
  const keys = Object.keys(body);
  try {
    if (keys.length === 1 && body.refresh === true) {
      const expected = readCustomerContext(request);
      if (request.headers.has("X-Customer-Context") && expected === null) return error("INVALID_REQUEST", 400);
      return await renew(target, saved, request.signal, expected);
    }
    if (saved.access || saved.refresh) return error("SIGN_OUT_REQUIRED", 409);
    if (keys.length === 1 && typeof body.phone === "string") {
      return json({ ticket: await issueCustomerPhoneChallenge(target.owner, body.phone, request.signal) }, 201);
    }
    if (keys.length !== 2 || typeof body.ticket !== "string" || typeof body.code !== "string") {
      return error("INVALID_REQUEST", 400);
    }
    const issued = await verifyCustomerPhoneChallenge(target.owner, body.ticket, body.code, request.signal);
    let grant: Grant | undefined;
    try {
      const verified = await current(target, issued.accessToken, request.signal);
      grant = await establishPersistentIdentitySession(target.owner, issued.accessToken, request.signal);
      request.signal.throwIfAborted();
      return receipt(target, verified, issued.accessToken, grant, true);
    } catch (cause) {
      await cleanup(target.owner, issued.accessToken, grant?.refreshToken);
      throw cause;
    }
  } catch (cause) { return ownerFailure(cause); }
}

export async function DELETE(request: Request): Promise<Response> {
  const target = config();
  if (!target) return error("OWNER_UNAVAILABLE", 503);
  if (!trustedCustomerRequest(request, target, "DELETE", "/api/customer-auth")) return error("FORBIDDEN", 403);
  try {
    await readBoundedBody(request, {
      mode: "empty", maxBytes: 0, timeoutMs: 2000, signal: request.signal, canonicalEmptyLength: true,
    }, () => undefined);
  } catch {
    return error("INVALID_REQUEST", 400);
  }
  const expected = readCustomerContext(request);
  const saved = readCustomerCookies(request, target.owner);
  if (!expected || !saved) return error("INVALID_REQUEST", 400);
  if (saved.actorId !== null && saved.actorId !== expected) return error("CUSTOMER_CONTEXT_CHANGED", 409);
  // The rendered actor is only a narrowing expectation. An expired access
  // token cannot identify a principal, but the refresh bearer can revoke
  // its own family at Identity under an atomic actor/role condition.
  const { access, refresh } = saved;
  let verified = false;
  try {
    if (access) {
      try {
        const session = await current(target, access, request.signal, saved.actorId);
        if (session.actorId !== expected) return error("CUSTOMER_CONTEXT_CHANGED", 409);
        verified = true;
      } catch (cause) { if (!isIdentitySessionDenied(cause) || !refresh) throw cause; }
    }
    if (!access && !refresh) return error("CUSTOMER_CONTEXT_CHANGED", 409);
    request.signal.throwIfAborted();
    if (refresh) {
      try {
        await revokePersistentIdentitySession(target.owner, refresh, request.signal, { actorId: expected, role: "customer" });
        // The owner atomically retires the access session belonging to
        // this family. Do not revoke a second, potentially unrelated family.
        return credentials(target, new Response(null, { status: 204, headers }));
      } catch (cause) {
        if (cause instanceof IdentityClientError && cause.code === "SESSION_CONTEXT_CHANGED") return error("CUSTOMER_CONTEXT_CHANGED", 409);
        if (!isIdentitySessionDenied(cause)) throw cause;
      }
    }
    if (verified && access) await confirmIdentityRevocation(() => revokeVerifiedIdentitySession(target.owner, access, request.signal));
    return credentials(target, new Response(null, { status: 204, headers }));
  } catch (cause) { return ownerFailure(cause); }
}

import {
  establishPersistentIdentitySession, IdentityClientError, issueCustomerPhoneChallenge,
  readVerifiedIdentitySession, revokePersistentIdentitySession, revokeVerifiedIdentitySession,
  rotatePersistentIdentitySession, type VerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";
import { readBoundedCustomerJSON } from "../../src/features/access/bounded-customer-json.ts";
import {
  type CustomerCookies, customerCookieName, customerRefreshCookieName, readCustomerCookies,
} from "../../src/features/access/customer-session-cookie.ts";

type Config = Readonly<{ browser: string; owner: string }>;
type Grant = Readonly<{ refreshToken: string; refreshExpiresAt: string }>;
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const state = (enabled: boolean, session: VerifiedIdentitySession | null, renewalRequired = false) =>
  ({ enabled, session, renewalRequired });
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) => json({ code }, status);

function loopback(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) &&
      Boolean(url.port) && raw === url.origin ? raw : null;
  } catch { return null; }
}

// Explicitly isolated only; no inferred owner, public configuration or production activation.
function config(): Config | null {
  if (process.env.BTHWANI_ISOLATED_TEST_MODE !== "true") return null;
  const browser = loopback(process.env.BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN);
  const owner = loopback(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN);
  return browser && owner && browser !== owner ? { browser, owner } : null;
}

function trusted(request: Request, target: Config, method: string): boolean {
  try {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const forwardedHost = request.headers.get("X-Forwarded-Host");
    const forwardedProto = request.headers.get("X-Forwarded-Proto");
    return request.method === method && url.origin === target.browser &&
      url.pathname === "/api/customer-auth" && !url.search && !url.hash &&
      request.headers.get("Host") === url.host &&
      request.headers.get("Sec-Fetch-Site") === "same-origin" &&
      (method === "GET" ? origin === null || origin === target.browser : origin === target.browser) &&
      (forwardedHost === null || forwardedHost === url.host) &&
      (forwardedProto === null || forwardedProto === "http") &&
      !["Authorization", "X-Actor-Id", "X-Role", "X-Operator-Role"].some(name => request.headers.has(name));
  } catch { return false; }
}

function lifetime(expiry: string): number {
  return Math.max(0, Math.floor((Date.parse(expiry) - Date.now()) / 1000));
}
function cookie(name: string, value: string, seconds: number): string {
  return name + "=" + value + "; Path=/api/customer-auth; HttpOnly; SameSite=Strict; Max-Age=" + seconds;
}
function credentials(response: Response, bearer = "", seconds = 0, grant?: Grant): Response {
  response.headers.append("Set-Cookie", cookie(customerCookieName, bearer, seconds));
  response.headers.append("Set-Cookie", cookie(customerRefreshCookieName, grant?.refreshToken ?? "",
    grant ? lifetime(grant.refreshExpiresAt) : 0));
  return response;
}
function ownerFailure(cause: unknown): Response {
  if (cause instanceof IdentityClientError && cause.status >= 400 && cause.status < 500) {
    return error(cause.code, cause.status);
  }
  return error("OWNER_UNAVAILABLE", 503);
}
const denied = (cause: unknown) => cause instanceof IdentityClientError && cause.status === 401;
async function confirmRevocation(action: () => Promise<void>): Promise<void> {
  try { await action(); } catch (cause) { if (!denied(cause)) throw cause; }
}
async function cleanup(owner: string, bearer: string, refresh?: string): Promise<void> {
  if (refresh) await revokePersistentIdentitySession(owner, refresh, AbortSignal.timeout(2000)).catch(() => undefined);
  await revokeVerifiedIdentitySession(owner, bearer, AbortSignal.timeout(2000)).catch(() => undefined);
}
async function current(target: Config, bearer: string, signal: AbortSignal) {
  const session = await readVerifiedIdentitySession(target.owner, bearer, signal);
  if (session.role !== "customer") throw new IdentityClientError(403, "FORBIDDEN");
  signal.throwIfAborted();
  return session;
}
function receipt(session: VerifiedIdentitySession, bearer: string, grant: Grant, login: boolean): Response {
  const seconds = lifetime(session.sessionExpiresAt);
  if (seconds <= 0 || lifetime(grant.refreshExpiresAt) <= 0) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  return credentials(json(login ? { session } : state(true, session)), bearer, seconds, grant);
}

// GET observes only; it never rotates, enrolls or revokes a credential.
export async function GET(request: Request): Promise<Response> {
  const target = config();
  if (!target) return json(state(false, null));
  if (!trusted(request, target, "GET")) return error("FORBIDDEN", 403);
  const saved = readCustomerCookies(request);
  if (!saved) return error("INVALID_REQUEST", 400);
  if (!saved.access) return json(state(true, null, Boolean(saved.refresh)));
  try {
    const session = await current(target, saved.access, request.signal);
    return json(state(true, session, Boolean(saved.refresh) && lifetime(session.sessionExpiresAt) <= 120));
  } catch (cause) {
    if (denied(cause)) return json(state(true, null, true));
    return ownerFailure(cause);
  }
}

async function renew(target: Config, saved: CustomerCookies, signal: AbortSignal): Promise<Response> {
  let before: VerifiedIdentitySession | null = null;
  if (saved.access) {
    try { before = await current(target, saved.access, signal); }
    catch (cause) { if (!denied(cause)) throw cause; }
  }
  if (!saved.refresh) {
    return before ? json(state(true, before)) : credentials(json(state(true, null)));
  }
  if (before && lifetime(before.sessionExpiresAt) > 120) return json(state(true, before));
  signal.throwIfAborted();
  let rotated: Awaited<ReturnType<typeof rotatePersistentIdentitySession>>;
  try { rotated = await rotatePersistentIdentitySession(target.owner, saved.refresh); }
  catch (cause) {
    if (denied(cause)) return credentials(json(state(true, null)));
    throw cause;
  }
  try {
    const verified = await current(target, rotated.accessToken, signal);
    if (before && before.actorId !== verified.actorId) throw new IdentityClientError(403, "FORBIDDEN");
    return receipt(verified, rotated.accessToken, rotated, false);
  } catch (cause) {
    await cleanup(target.owner, rotated.accessToken, rotated.refreshToken);
    return credentials(ownerFailure(cause));
  }
}

export async function POST(request: Request): Promise<Response> {
  const target = config();
  if (!target) return error("OWNER_UNAVAILABLE", 503);
  if (!trusted(request, target, "POST")) return error("FORBIDDEN", 403);
  const saved = readCustomerCookies(request);
  if (!saved) return error("INVALID_REQUEST", 400);
  const parsed = await readBoundedCustomerJSON(request, 512);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return error("INVALID_REQUEST", 400);
  const body = parsed as Record<string, unknown>;
  const keys = Object.keys(body);
  try {
    if (keys.length === 1 && body.refresh === true) return await renew(target, saved, request.signal);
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
      return receipt(verified, issued.accessToken, grant, true);
    } catch (cause) {
      await cleanup(target.owner, issued.accessToken, grant?.refreshToken);
      throw cause;
    }
  } catch (cause) { return ownerFailure(cause); }
}

export async function DELETE(request: Request): Promise<Response> {
  const target = config();
  if (!target) return error("OWNER_UNAVAILABLE", 503);
  if (!trusted(request, target, "DELETE")) return error("FORBIDDEN", 403);
  if (request.body !== null || ![null, "0"].includes(request.headers.get("Content-Length")) ||
    request.headers.has("Transfer-Encoding")) return error("INVALID_REQUEST", 400);
  const saved = readCustomerCookies(request);
  if (!saved) return error("INVALID_REQUEST", 400);
  try {
    const { access, refresh } = saved;
    if (access) {
      try { await current(target, access, request.signal); }
      catch (cause) { if (!denied(cause)) throw cause; }
    }
    if (refresh) await confirmRevocation(() => revokePersistentIdentitySession(target.owner, refresh, request.signal));
    if (access) await confirmRevocation(() => revokeVerifiedIdentitySession(target.owner, access, request.signal));
    return credentials(new Response(null, { status: 204, headers }));
  } catch (cause) { return ownerFailure(cause); }
}

import { readBoundedBody } from "@bthwani/http-json";
import { IdentityClientError, isIdentityActorId, readVerifiedIdentitySession } from "@bthwani/identity";

export type CustomerWebConfig = Readonly<{ browser: string; owner: string }>;
function loopback(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) &&
      url.port && raw === url.origin ? raw : null;
  } catch { return null; }
}

// Explicitly isolated only; no inferred owner, public configuration or production activation.
export function customerWebConfig(): CustomerWebConfig | null {
  if (process.env.BTHWANI_ISOLATED_TEST_MODE !== "true") return null;
  const browser = loopback(process.env.BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN);
  const owner = loopback(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN);
  return browser && owner && browser !== owner ? { browser, owner } : null;
}

export function trustedCustomerRequest(request: Request, target: CustomerWebConfig, method: string, path: string, allowQuery = false): boolean {
  try {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const forwardedHost = request.headers.get("X-Forwarded-Host");
    const forwardedProto = request.headers.get("X-Forwarded-Proto");
    return request.method === method && url.origin === target.browser &&
      url.pathname === path && (allowQuery || !url.search) && !url.hash &&
      request.headers.get("Host") === url.host &&
      request.headers.get("Sec-Fetch-Site") === "same-origin" &&
      (method === "GET" ? origin === null || origin === target.browser : origin === target.browser) &&
      (forwardedHost === null || forwardedHost === url.host) &&
      (forwardedProto === null || forwardedProto === "http") &&
      !["Authorization", "X-Actor-Id", "X-Role", "X-Operator-Role"].some(name => request.headers.has(name));
  } catch { return false; }
}

// The context is an opaque actor expectation, not authorization. Use the
// same canonical URI-component representation on every Customer Web route.
export function readCustomerContext(request: Request): string | null {
  const encoded = request.headers.get("X-Customer-Context");
  if (!encoded) return null;
  try {
    const actor = decodeURIComponent(encoded);
    return isIdentityActorId(actor) && encodeURIComponent(actor) === encoded ? actor : null;
  } catch {
    return null;
  }
}

export async function readCurrentCustomer(target: CustomerWebConfig, bearer: string, signal: AbortSignal) {
  const session = await readVerifiedIdentitySession(target.owner, bearer, signal);
  if (session.role !== "customer") throw new IdentityClientError(403, "FORBIDDEN");
  signal.throwIfAborted();
  return session;
}

// Expo Web supplies a stream for non-GET requests even when the wire carries
// no content. Admit only an empty representation before dispatching to owners.
export async function admitsEmptyCustomerRequest(request: Request): Promise<boolean> {
  try {
    await readBoundedBody(request, {
      mode: "empty",
      maxBytes: 0,
      timeoutMs: 2000,
      signal: request.signal,
      requireNullBody: request.method === "GET",
      canonicalEmptyLength: true,
      discardUnacquired: false,
      admitHeaders(headers) {
        if (["Content-Encoding", "Content-Type", "Trailer"].some(name => headers.has(name))) {
          throw new Error("Unexpected bodyless Customer request representation");
        }
      },
    }, () => undefined);
    return true;
  } catch {
    return false;
  }
}

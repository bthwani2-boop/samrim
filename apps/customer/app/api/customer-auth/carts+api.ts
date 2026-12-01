import { DshPublicError, isCustomerCartStoreId, listCurrentCustomerCarts } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { readCustomerCookies } from "../../../src/features/access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, readCustomerContext, trustedCustomerRequest } from "../../../src/features/access/customer-web-boundary.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: 400 | 401 | 403 | 503) => Response.json({ error: status === 400 ? "INVALID_REQUEST"
  : status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE" }, { status, headers });

function identityFailure(error: unknown): Response {
  if (error instanceof IdentityClientError) {
    if (error.status === 401 && error.code === "UNAUTHORIZED") return reject(401);
    if (error.status === 403 && error.code === "FORBIDDEN") return reject(403);
  }
  return reject(503);
}

// The native route owns only the server-side cookie-to-owner read boundary.
export async function GET(request: Request): Promise<Response> {
  const config = customerWebConfig();
  const origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return reject(503);
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port ||
        owner.port === new URL(config.browser).port) return reject(503);
  } catch { return reject(503); }
  if (!trustedCustomerRequest(request, config, "GET", "/api/customer-auth/carts", true)) return reject(403);
  if (request.body !== null || ![null, "0"].includes(request.headers.get("Content-Length")) ||
      request.headers.has("Transfer-Encoding")) return reject(400);
  const query = new URL(request.url).searchParams;
  const after = query.get("after");
  if (query.size !== (after === null ? 0 : 1) || (after !== null && !isCustomerCartStoreId(after))) return reject(400);
  const expected = readCustomerContext(request);
  if (!expected) return reject(400);
  const cookies = readCustomerCookies(request);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  try {
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== expected) return reject(403);
    const initialExpiry = identitySessionExpiryMilliseconds(before.sessionExpiresAt) ?? 0;
    if (initialExpiry <= Date.now()) return reject(401);
    signal.throwIfAborted();
    let value: Awaited<ReturnType<typeof listCurrentCustomerCarts>> | undefined;
    try {
      value = await listCurrentCustomerCarts(origin, cookies.access, before.actorId, after ?? undefined, signal);
    } catch (error) {
      // A DSH denial is not an authoritative Identity denial. Only the
      // current Identity readback may establish session loss.
      if (!(error instanceof DshPublicError) || ![401, 403].includes(error.status)) return reject(503);
    }
    const current = await readCurrentCustomer(config, cookies.access, signal);
    signal.throwIfAborted();
    if (current.actorId !== before.actorId ||
        Math.min(initialExpiry, identitySessionExpiryMilliseconds(current.sessionExpiresAt) ?? 0) <= Date.now()) return reject(401);
    if (!value) return reject(503);
    return Response.json(value, { headers });
  } catch (error) {
    return signal.aborted ? reject(503) : identityFailure(error);
  }
}

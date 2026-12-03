import { isPublicId, listCurrentCustomerCarts } from "@bthwani/dsh";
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
  if (query.size !== (after === null ? 0 : 1) || (after !== null && !isPublicId(after))) return reject(400);
  const expected = readCustomerContext(request);
  if (!expected) return reject(400);
  const cookies = readCustomerCookies(request, config.owner);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);
  const timeoutMs = 10000;
  const cutoff = performance.now() + timeoutMs;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
  const withinBudget = () => !signal.aborted && performance.now() < cutoff;
  try {
    if (!withinBudget()) return reject(503);
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (!withinBudget()) return reject(503);
    if (before.actorId !== expected || (cookies.actorId !== null && cookies.actorId !== before.actorId)) return reject(403);
    const initialExpiry = identitySessionExpiryMilliseconds(before.sessionExpiresAt) ?? 0;
    if (initialExpiry <= Date.now()) return reject(401);
    let value: Awaited<ReturnType<typeof listCurrentCustomerCarts>> | undefined;
    try {
      value = await listCurrentCustomerCarts(origin, cookies.access, before.actorId, after ?? undefined, signal);
    } catch {
      // Only Identity can establish session loss, regardless of the owner outcome.
    }
    if (!withinBudget()) return reject(503);
    const current = await readCurrentCustomer(config, cookies.access, signal);
    if (!withinBudget()) return reject(503);
    if (current.actorId !== before.actorId ||
        Math.min(initialExpiry, identitySessionExpiryMilliseconds(current.sessionExpiresAt) ?? 0) <= Date.now()) return reject(401);
    if (!value) return reject(503);
    return Response.json(value, { headers });
  } catch (error) {
    return withinBudget() ? identityFailure(error) : reject(503);
  }
}

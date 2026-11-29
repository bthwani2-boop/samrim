import { DshPublicError, listCurrentCustomerCarts } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { readCustomerCookies } from "../../../src/features/access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, readCustomerContext, trustedCustomerRequest } from "../../../src/features/access/customer-web-boundary.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: number) => Response.json({ error: status === 400 ? "INVALID_REQUEST"
  : status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE" }, { status, headers });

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
  if (query.size !== (after === null ? 0 : 1) || (after !== null && !/^[a-z0-9-]{1,64}$/.test(after))) return reject(400);
  const expected = readCustomerContext(request);
  if (!expected) return reject(400);
  const cookies = readCustomerCookies(request);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  try {
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== expected) return reject(403);
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return reject(401);
    signal.throwIfAborted();
    const value = await listCurrentCustomerCarts(origin, cookies.access, before.actorId, after ?? undefined, signal);
    const current = await readCurrentCustomer(config, cookies.access, signal);
    signal.throwIfAborted();
    if (value.actorId !== before.actorId || current.actorId !== before.actorId ||
        !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(current.sessionExpiresAt)) > Date.now())) return reject(401);
    return Response.json(value, { headers });
  } catch (error) {
    if ((error instanceof IdentityClientError || error instanceof DshPublicError) &&
        [400, 401, 403].includes(error.status)) return reject(error.status);
    return reject(503);
  }
}

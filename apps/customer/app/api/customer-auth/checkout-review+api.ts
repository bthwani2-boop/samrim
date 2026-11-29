import { DshPublicError, reviewCurrentCustomerCheckout, validCustomerCheckoutReviewInput } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { readBoundedCustomerJSON } from "../../../src/features/access/bounded-customer-json.ts";
import { readCustomerCookies } from "../../../src/features/access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, trustedCustomerRequest } from "../../../src/features/access/customer-web-boundary.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: number, code = status === 400 ? "INVALID_REQUEST" :
  status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE") =>
  Response.json({ error: code }, { status, headers });
const conflicts = new Set(["CART_VERSION_CONFLICT", "SALES_CHANNEL_NOT_ELIGIBLE",
  "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE", "ADDRESS_VERSION_CONFLICT"]);

// Server-side cookie boundary only. DSH owns the non-mutating review.
export async function POST(request: Request): Promise<Response> {
  const config = customerWebConfig();
  const origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return reject(503);
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port ||
        owner.port === new URL(config.browser).port) return reject(503);
  } catch { return reject(503); }
  if (!trustedCustomerRequest(request, config, "POST", "/api/customer-auth/checkout-review", true)) return reject(403);
  const query = new URL(request.url).searchParams;
  const store = query.get("storeId");
  if (query.size !== 1 || !store || !/^[a-z0-9-]{1,64}$/.test(store) || request.headers.has("Content-Encoding")) return reject(400);
  const context = request.headers.get("X-Customer-Context");
  if (!context) return reject(400);
  let expected: string;
  try {
    expected = decodeURIComponent(context);
    if (!expected || encodeURIComponent(expected) !== context) return reject(400);
  } catch { return reject(400); }
  const cookies = readCustomerCookies(request);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  try {
    const input = await readBoundedCustomerJSON({ headers: request.headers, body: request.body, signal }, 4096);
    if (!validCustomerCheckoutReviewInput(input)) return reject(400);
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== expected) return reject(403);
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return reject(401);
    signal.throwIfAborted();
    let outcome: { review: Awaited<ReturnType<typeof reviewCurrentCustomerCheckout>>; error: null } |
      { review: null; error: unknown };
    try {
      outcome = { review: await reviewCurrentCustomerCheckout(origin, cookies.access, before.actorId, store, input, signal), error: null };
    } catch (error) { outcome = { review: null, error }; }
    const after = await readCurrentCustomer(config, cookies.access, signal);
    signal.throwIfAborted();
    if (after.actorId !== before.actorId ||
        !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt)) > Date.now())) return reject(401);
    if (outcome.review === null) {
      const error = outcome.error;
      if (error instanceof DshPublicError) {
        if (error.status === 409 && conflicts.has(error.code)) return reject(409, error.code);
        if ([400, 401, 403].includes(error.status)) return reject(error.status);
      }
      return reject(503);
    }
    if (outcome.review.actorId !== before.actorId) return reject(401);
    return Response.json(outcome.review, { headers });
  } catch (error) {
    if (error instanceof IdentityClientError && [401, 403].includes(error.status)) return reject(error.status);
    return reject(503);
  }
}

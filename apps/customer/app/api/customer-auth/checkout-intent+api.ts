import { type CustomerCheckoutIntentPage, type CustomerCheckoutReviewInput, customerCheckoutReviewMaxBytes, DshPublicError, isPublicId, listCurrentCustomerCheckoutIntents, readCurrentCustomerCheckoutIntent, recordCurrentCustomerCheckoutIntent, validCustomerCheckoutReviewInput } from "@bthwani/dsh";
import { readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError } from "@bthwani/identity";
import { readCustomerCookies } from "../../../src/features/access/customer-session-cookie.ts";
import { admitsEmptyCustomerRequest, customerWebConfig, readCurrentCustomer, readCustomerContext, trustedCustomerRequest } from "../../../src/features/access/customer-web-boundary.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: number, code = status === 400 ? "INVALID_REQUEST" :
  status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE") =>
  Response.json({ error: code }, { status, headers });
const unknown = () => reject(503, "OPERATION_RESULT_UNKNOWN");

// A receipt records purchase intent only. It is neither a quote nor permission
// to allocate money. Recovery always uses the caller's original operation ID.
async function handle(request: Request, method: "GET" | "POST"): Promise<Response> {
  const config = customerWebConfig(), origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return reject(503);
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port ||
        owner.port === new URL(config.browser).port) return reject(503);
  } catch { return reject(503); }
  if (!trustedCustomerRequest(request, config, method, "/api/customer-auth/checkout-intent", true)) return reject(403);
  const query = new URL(request.url).searchParams;
  const store = query.get("storeId"), operation = query.get("operationId");
  const cursor = query.get("after");
  const validSelector = (value: string) => value.length >= 8 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);
  if (!isPublicId(store) || request.headers.has("Content-Encoding")) return reject(400);
  if (operation !== null) {
    if (query.size !== 2 || !validSelector(operation) || cursor !== null) return reject(400);
  } else if (method !== "GET" || query.size !== (cursor === null ? 1 : 2) ||
      (cursor !== null && !validSelector(cursor))) return reject(400);
  const actor = readCustomerContext(request);
  if (!actor) return reject(400);
  const cookies = readCustomerCookies(request, config.owner);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);

  const cutoff = performance.now() + 10000;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  const ensureCurrent = () => {
    signal.throwIfAborted();
    if (performance.now() >= cutoff) throw Error("CHECKOUT_INTENT_DEADLINE");
  };
  let input: CustomerCheckoutReviewInput | undefined;
  if (method === "GET") {
    if (!await admitsEmptyCustomerRequest(request)) return reject(400);
  } else {
    try {
      const raw = await readBoundedJSON(request, { direction: "request", signal, maxBytes: customerCheckoutReviewMaxBytes, timeoutMs: 2000 });
      if (!validCustomerCheckoutReviewInput(raw)) return reject(400);
      input = raw;
    } catch { return reject(400); }
  }
  let dispatched = false;
  try {
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== actor || (cookies.actorId !== null && cookies.actorId !== before.actorId)) return reject(403);
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return reject(401);
    ensureCurrent();
    let outcome: { value: Awaited<ReturnType<typeof readCurrentCustomerCheckoutIntent>> | CustomerCheckoutIntentPage; error: null } |
      { value: null; error: unknown };
    try {
      dispatched = input !== undefined;
      const value = operation === null
        ? await listCurrentCustomerCheckoutIntents(origin, cookies.access, actor, store, cursor ?? undefined, signal)
        : input !== undefined
          ? await recordCurrentCustomerCheckoutIntent(origin, cookies.access, actor, store, operation, input, signal)
          : await readCurrentCustomerCheckoutIntent(origin, cookies.access, actor, store, operation, signal);
      outcome = { value, error: null };
    } catch (error) { outcome = { value: null, error }; }
    ensureCurrent();
    const after = await readCurrentCustomer(config, cookies.access, signal);
    ensureCurrent();
    if (after.actorId !== actor ||
        !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt)) > Date.now())) return dispatched ? unknown() : reject(401);
    if (outcome.value !== null) return Response.json(outcome.value, { headers });
    // SDK admits only operation-specific status/code combinations. A missing
    // receipt does not establish that an outstanding POST did not commit.
    const error = outcome.error;
    if (error instanceof DshPublicError) {
      if (dispatched && error.status === 409) return reject(409, error.code);
      if (operation !== null && !dispatched && error.status === 404) return reject(404, error.code);
    }
    return dispatched ? unknown() : reject(503);
  } catch (error) {
    if (dispatched) return unknown();
    if (error instanceof IdentityClientError && [401, 403].includes(error.status)) return reject(error.status);
    return reject(503);
  }
}

export function GET(request: Request) { return handle(request, "GET"); }
export function POST(request: Request) { return handle(request, "POST"); }

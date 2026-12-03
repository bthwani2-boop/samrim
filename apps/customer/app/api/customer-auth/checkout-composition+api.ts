import { type CheckoutCompositionChild, type CustomerCheckoutComposition, captureCheckoutCompositionChildren, DshPublicError, readCurrentCustomerCheckoutComposition, recordCurrentCustomerCheckoutComposition } from "@bthwani/dsh";
import { readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError } from "@bthwani/identity";
import { readCustomerCookies } from "../../../src/features/access/customer-session-cookie.ts";
import { admitsEmptyCustomerRequest, customerWebConfig, readCurrentCustomer, readCustomerContext, trustedCustomerRequest } from "../../../src/features/access/customer-web-boundary.ts";
import { compositionOperation, compositionRoute } from "../../../src/features/multi-store-checkout/checkout-composition-core.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const rejection = (status: number, error = status === 400 ? "INVALID_REQUEST" : status === 401 ? "UNAUTHORIZED" :
  status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE") => Response.json({ error }, { status, headers });

async function handle(request: Request, method: "GET" | "POST") {
  const config = customerWebConfig(), origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return rejection(503);
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port || owner.port === new URL(config.browser).port) return rejection(503);
  } catch { return rejection(503); }
  if (!trustedCustomerRequest(request, config, method, compositionRoute, true)) return rejection(403);
  const operation = new URL(request.url).searchParams.get("operationId");
  if (!compositionOperation(operation) || request.url !== `${config.browser}${compositionRoute}?operationId=${operation}` ||
    request.headers.has("Content-Encoding")) return rejection(400);
  const actor = readCustomerContext(request);
  const cookies = readCustomerCookies(request, config.owner);
  if (!actor || !cookies) return rejection(400);
  if (!cookies.access) return rejection(401);

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  const cutoff = performance.now() + 10_000;
  function current() {
    signal.throwIfAborted();
    if (performance.now() >= cutoff) throw new Error("Checkout composition deadline elapsed");
  }
  let children: CheckoutCompositionChild[] | undefined;
  if (method === "GET") {
    if (!await admitsEmptyCustomerRequest(request)) return rejection(400);
  } else {
    try {
      const body = await readBoundedJSON(request, { direction: "request", signal, maxBytes: 32 * 1024, timeoutMs: 2000 });
      if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !Object.hasOwn(body, "children") || !("children" in body)) return rejection(400);
      children = captureCheckoutCompositionChildren(body.children);
      if (!children) return rejection(400);
    } catch { return rejection(400); }
  }

  let sent = false;
  try {
    current();
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== actor || (cookies.actorId !== null && cookies.actorId !== before.actorId)) return rejection(403);
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return rejection(401);
    current();
    let value: CustomerCheckoutComposition | undefined, failure: unknown;
    try {
      sent = children !== undefined;
      value = children ? await recordCurrentCustomerCheckoutComposition(origin, cookies.access, actor, operation, children, signal)
        : await readCurrentCustomerCheckoutComposition(origin, cookies.access, actor, operation, signal);
    } catch (error) { failure = error; }
    current();
    const after = await readCurrentCustomer(config, cookies.access, signal);
    current();
    if (after.actorId !== actor || !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt)) > Date.now())) {
      return sent ? rejection(503, "OPERATION_RESULT_UNKNOWN") : rejection(401);
    }
    if (value) return Response.json(value, { headers });
    if (failure instanceof DshPublicError && ((sent && failure.status === 409 && failure.code === "CHECKOUT_COMPOSITION_CONFLICT") ||
      (!sent && failure.status === 404 && failure.code === "CHECKOUT_COMPOSITION_NOT_FOUND"))) return rejection(failure.status, failure.code);
  } catch (error) {
    if (!sent && error instanceof IdentityClientError && (error.status === 401 || error.status === 403)) return rejection(error.status);
  }
  return sent ? rejection(503, "OPERATION_RESULT_UNKNOWN") : rejection(503);
}

export function GET(request: Request) { return handle(request, "GET"); }
export function POST(request: Request) { return handle(request, "POST"); }

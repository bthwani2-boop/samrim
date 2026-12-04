import { isNotificationId, listActorNotifications, markActorNotificationRead } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { readCustomerCookies } from "../../../src/features/access/customer-session-cookie.ts";
import { admitsEmptyCustomerRequest, customerWebConfig, readCurrentCustomer, readCustomerContext, trustedCustomerRequest } from "../../../src/features/access/customer-web-boundary.ts";

const path = "/api/customer-auth/notifications";
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: number, error: string) => Response.json({ error }, { status, headers });
const unavailable = () => reject(503, "OWNER_UNAVAILABLE");
const unknown = () => reject(503, "OPERATION_RESULT_UNKNOWN");

// Browser cookie to DSH owner boundary; the browser cannot select another
// actor or destination. DSH owns the event, read state and acknowledgement.
async function handle(request: Request, method: "GET" | "POST"): Promise<Response> {
  const config = customerWebConfig(), origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return unavailable();
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port || owner.port === new URL(config.browser).port) return unavailable();
  } catch { return unavailable(); }
  if (!trustedCustomerRequest(request, config, method, path, true)) return reject(403, "FORBIDDEN");
  if (!(await admitsEmptyCustomerRequest(request))) return reject(400, "INVALID_REQUEST");
  const query = new URL(request.url).searchParams;
  const id = query.get("eventId"), after = query.get("after");
  const readiness = query.get("includeOrderReadiness");
  if (method === "POST" ? query.size !== 1 || !isNotificationId(id) :
      id !== null || query.size !== Number(after !== null) + Number(readiness !== null) ||
      (after !== null && !isNotificationId(after)) || (readiness !== null && readiness !== "1")) return reject(400, "INVALID_REQUEST");
  const expected = readCustomerContext(request), cookies = readCustomerCookies(request, config.owner);
  if (!expected || !cookies) return reject(400, "INVALID_REQUEST");
  if (!cookies.access) return reject(401, "UNAUTHORIZED");
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  let dispatched = false;
  try {
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== expected || (cookies.actorId !== null && cookies.actorId !== before.actorId)) return reject(403, "FORBIDDEN");
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return reject(401, "UNAUTHORIZED");
    signal.throwIfAborted();
    dispatched = method === "POST";
    const value = await (method === "POST" && id !== null
      ? markActorNotificationRead(origin, cookies.access, before.actorId, id, signal)
      : listActorNotifications(origin, cookies.access, before.actorId, after ?? undefined, signal, readiness === "1")).catch(() => null);
    signal.throwIfAborted();
    const current = await readCurrentCustomer(config, cookies.access, signal);
    signal.throwIfAborted();
    if (current.actorId !== before.actorId ||
        !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(current.sessionExpiresAt)) > Date.now())) {
      return dispatched ? unknown() : reject(401, "UNAUTHORIZED");
    }
    if (!value || value.actorId !== expected) return dispatched ? unknown() : unavailable();
    return Response.json(value, { headers });
  } catch (cause) {
    if (dispatched) return unknown();
    if (cause instanceof IdentityClientError &&
      ((cause.status === 401 && cause.code === "UNAUTHORIZED") || (cause.status === 403 && cause.code === "FORBIDDEN"))) return reject(cause.status, cause.code);
    return unavailable();
  }
}

export const GET = (request: Request) => handle(request, "GET");
export const POST = (request: Request) => handle(request, "POST");

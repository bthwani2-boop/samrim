import {
  type CustomerCartChange, DshCartError, isCustomerCartStoreId, isDefinitiveCustomerCartRejection, prepareCustomerCartChange, readCurrentCustomerCart,
  readCurrentCustomerCartMerchandiseEstimate, replaceCurrentCustomerCart,
} from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { readBoundedCustomerJSON } from "../access/bounded-customer-json.ts";
import { readCustomerCookies } from "../access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, trustedCustomerRequest } from "../access/customer-web-boundary.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: number, code = status === 400 ? "INVALID_REQUEST" :
  status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE") => Response.json({ error: code }, { status, headers });
const unknown = () => reject(503, "OPERATION_RESULT_UNKNOWN");

// Both fixed cart routes share the same authenticated server boundary. No
// caller-supplied destination, credentials, owner roles or arbitrary operation.
export async function handleCartOwner(request: Request, kind: "GET" | "PUT" | "ESTIMATE"): Promise<Response> {
  const config = customerWebConfig(), origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return reject(503);
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port || owner.port === new URL(config.browser).port) return reject(503);
  } catch { return reject(503); }
  const path = kind === "ESTIMATE" ? "/api/customer-auth/cart-estimate" : "/api/customer-auth/cart";
  if (!trustedCustomerRequest(request, config, kind === "PUT" ? "PUT" : "GET", path, true)) return reject(403);
  const query = new URL(request.url).searchParams, store = query.get("storeId");
  const versionText = query.get("expectedVersion"), version = Number(versionText);
  if (!isCustomerCartStoreId(store) || query.size !== (kind === "ESTIMATE" ? 2 : 1) ||
      (kind === "ESTIMATE" && (versionText === null || !/^(0|[1-9][0-9]*)$/.test(versionText) || !Number.isSafeInteger(version)))) return reject(400);
  if (kind !== "PUT" && (request.body !== null || ![null, "0"].includes(request.headers.get("Content-Length")) ||
      request.headers.has("Transfer-Encoding"))) return reject(400);
  if (request.headers.has("Content-Encoding")) return reject(400);
  const context = request.headers.get("X-Customer-Context");
  let actor: string;
  try {
    if (!context) return reject(400);
    actor = decodeURIComponent(context);
    if (!actor || encodeURIComponent(actor) !== context) return reject(400);
  } catch { return reject(400); }
  const cookies = readCustomerCookies(request);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  let command: CustomerCartChange | undefined;
  if (kind === "PUT") {
    try { command = prepareCustomerCartChange(await readBoundedCustomerJSON({ headers: request.headers, body: request.body, signal }, 8192)); }
    catch { return reject(400); }
  }
  let dispatched = false;
  try {
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== actor) return reject(403);
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return reject(401);
    signal.throwIfAborted();
    dispatched = command !== undefined;
    let outcome: { value: Awaited<ReturnType<typeof readCurrentCustomerCart | typeof readCurrentCustomerCartMerchandiseEstimate | typeof replaceCurrentCustomerCart>>; error: null } |
      { value: null; error: unknown };
    try {
      const value = command ? await replaceCurrentCustomerCart(origin, cookies.access, store, actor, command, signal)
        : kind === "ESTIMATE" ? await readCurrentCustomerCartMerchandiseEstimate(origin, cookies.access, store, actor, version, signal)
          : await readCurrentCustomerCart(origin, cookies.access, store, actor, signal);
      outcome = { value, error: null };
    } catch (error) { outcome = { value: null, error }; }
    const after = await readCurrentCustomer(config, cookies.access, signal);
    signal.throwIfAborted();
    if (after.actorId !== actor || !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt)) > Date.now())) return dispatched ? unknown() : reject(401);
    if (outcome.value === null) {
      if (isDefinitiveCustomerCartRejection(outcome.error)) return reject(outcome.error.status, outcome.error.code);
      if (dispatched) return unknown();
      if (outcome.error instanceof DshCartError && [401, 403].includes(outcome.error.status)) return reject(outcome.error.status);
      return reject(503);
    }
    return Response.json(outcome.value, { headers });
  } catch (error) {
    if (dispatched) return unknown();
    if (error instanceof IdentityClientError && [401, 403].includes(error.status)) return reject(error.status);
    return reject(503);
  }
}

import {
  type CustomerAddressChange, DshPublicError, evaluateDeliveryServiceability, getCustomerAddress,
  isCustomerAddressId, listCustomerAddresses, normalizeCustomerAddressChange, saveCustomerAddress,
} from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { readBoundedCustomerJSON } from "../access/bounded-customer-json.ts";
import { readCustomerCookies } from "../access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, trustedCustomerRequest } from "../access/customer-web-boundary.ts";
import { definitiveAddressRejection } from "./address-session.ts";

type Command =
  | { kind: "list"; after?: string }
  | { kind: "read"; id: string }
  | { kind: "serviceability"; id: string; store: string }
  | { kind: "save"; id: string; change: CustomerAddressChange };
type Method = "GET" | "PUT" | "SERVICEABILITY";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: number, error: string) => Response.json({ error }, { status, headers });
const unavailable = () => reject(503, "OWNER_UNAVAILABLE");
const unknown = () => reject(503, "OPERATION_RESULT_UNKNOWN");

async function admit(request: Request, method: Method): Promise<Command | null> {
  const query = new URL(request.url).searchParams;
  const id = query.get("addressId");
  if (method !== "PUT" && (request.body !== null || ![null, "0"].includes(request.headers.get("Content-Length")) ||
      request.headers.has("Transfer-Encoding"))) return null;
  if (method === "SERVICEABILITY") {
    const store = query.get("storeId");
    return query.size === 2 && id && isCustomerAddressId(id) && store && /^[a-z0-9-]{1,64}$/.test(store)
      ? { kind: "serviceability", id, store } : null;
  }
  if (method === "PUT") {
    if (query.size !== 1 || !id || !isCustomerAddressId(id)) return null;
    const change = normalizeCustomerAddressChange(await readBoundedCustomerJSON(request, 4096));
    return change ? { kind: "save", id, change } : null;
  }
  if (id !== null) return query.size === 1 && isCustomerAddressId(id) ? { kind: "read", id } : null;
  const after = query.get("after");
  if (query.size === 0) return { kind: "list" };
  return query.size === 1 && after && isCustomerAddressId(after) ? { kind: "list", after } : null;
}

function execute(origin: string, bearer: string, actor: string, command: Command, signal: AbortSignal) {
  switch (command.kind) {
    case "list": return listCustomerAddresses(origin, bearer, actor, command.after, signal);
    case "read": return getCustomerAddress(origin, bearer, actor, command.id, signal);
    case "save": return saveCustomerAddress(origin, bearer, actor, command.id, command.change, signal);
    case "serviceability": return evaluateDeliveryServiceability(origin, bearer, actor, command.store, command.id, signal);
  }
}

export async function handleCustomerAddressOwner(request: Request, method: Method): Promise<Response> {
  const config = customerWebConfig();
  const origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return unavailable();
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port ||
      owner.port === new URL(config.browser).port) return unavailable();
  } catch { return unavailable(); }
  const path = method === "SERVICEABILITY" ? "/api/customer-auth/serviceability" : "/api/customer-auth/addresses";
  if (!trustedCustomerRequest(request, config, method === "PUT" ? "PUT" : "GET", path, true)) return reject(403, "FORBIDDEN");
  const cookies = readCustomerCookies(request);
  if (!cookies) return reject(400, "INVALID_REQUEST");
  if (!cookies.access) return reject(401, "UNAUTHORIZED");
  const encoded = request.headers.get("X-Customer-Context");
  let expected: string;
  try {
    if (!encoded) return reject(400, "INVALID_REQUEST");
    expected = decodeURIComponent(encoded);
    if (!expected || encodeURIComponent(expected) !== encoded) return reject(400, "INVALID_REQUEST");
  } catch { return reject(400, "INVALID_REQUEST"); }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  let dispatched = false;
  try {
    const command = await admit(request, method);
    if (!command) return reject(400, "INVALID_REQUEST");
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== expected) return reject(403, "FORBIDDEN");
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return reject(401, "UNAUTHORIZED");
    signal.throwIfAborted();
    dispatched = command.kind === "save";
    let outcome: { value: Awaited<ReturnType<typeof execute>>; error: null } | { value: null; error: unknown };
    try {
      outcome = { value: await execute(origin, cookies.access, before.actorId, command, signal), error: null };
    } catch (error) { outcome = { value: null, error }; }
    const after = await readCurrentCustomer(config, cookies.access, signal);
    signal.throwIfAborted();
    if (after.actorId !== before.actorId ||
      !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt)) > Date.now())) {
      return dispatched ? unknown() : reject(401, "UNAUTHORIZED");
    }
    if (outcome.value === null) {
      const cause = outcome.error;
      if (dispatched) return definitiveAddressRejection(cause) ? reject(cause.status, cause.code) : unknown();
      if (cause instanceof DshPublicError && (
        (cause.status === 404 && cause.code === "ADDRESS_NOT_FOUND") ||
        (cause.status === 400 && cause.code === "INVALID_REQUEST"))) return reject(cause.status, cause.code);
      return unavailable();
    }
    if (outcome.value.actorId !== before.actorId) return dispatched ? unknown() : unavailable();
    return Response.json(outcome.value, { headers });
  } catch (cause) {
    if (dispatched) return unknown();
    if (cause instanceof IdentityClientError && [401, 403].includes(cause.status)) {
      return reject(cause.status, cause.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN");
    }
    return unavailable();
  }
}

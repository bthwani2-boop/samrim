import {
  getCustomerFavoriteStore, isFavoriteStoreId, listCustomerFavoriteStores, setCustomerFavoriteStore,
} from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { readCustomerCookies } from "../../../src/features/access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, readCustomerContext, trustedCustomerRequest } from "../../../src/features/access/customer-web-boundary.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const path = "/api/customer-auth/favorite-stores";
const failure = (status: number, error: string) => Response.json({ error }, { status, headers });
const unavailable = () => failure(503, "OWNER_UNAVAILABLE");
const unknown = () => failure(503, "OPERATION_RESULT_UNKNOWN");

async function handle(request: Request, method: "GET" | "PUT") {
  const config = customerWebConfig();
  const origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  if (!config || !origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return unavailable();
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port ||
      owner.port === new URL(config.browser).port) return unavailable();
  } catch { return unavailable(); }
  if (!trustedCustomerRequest(request, config, method, path, true)) return failure(403, "FORBIDDEN");
  const query = new URL(request.url).searchParams;
  const store = query.get("storeId");
  const after = query.get("after");
  const favorite = query.get("favorite");
  const mutation = method === "PUT";
  if (request.body !== null || ![null, "0"].includes(request.headers.get("Content-Length")) ||
    request.headers.has("Transfer-Encoding") ||
    (store !== null && !isFavoriteStoreId(store)) ||
    (after !== null && !isFavoriteStoreId(after)) ||
    (mutation
      ? !store || after !== null || (favorite !== "true" && favorite !== "false") || query.size !== 2
      : favorite !== null || (store !== null && after !== null) || query.size !== (store !== null || after !== null ? 1 : 0))) {
    return failure(400, "INVALID_REQUEST");
  }
  const cookies = readCustomerCookies(request);
  if (!cookies) return failure(400, "INVALID_REQUEST");
  if (!cookies.access) return failure(401, "UNAUTHORIZED");
  const expected = readCustomerContext(request);
  if (!expected) return failure(400, "INVALID_REQUEST");
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
  let dispatched = false;
  try {
    const before = await readCurrentCustomer(config, cookies.access, signal);
    if (before.actorId !== expected) return failure(403, "FORBIDDEN");
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return failure(401, "UNAUTHORIZED");
    signal.throwIfAborted();
    dispatched = mutation;
    // The DSH exchange cannot establish Identity denial. Reverify Identity
    // even after a refused or invalid DSH result.
    const value = await (mutation && store
      ? setCustomerFavoriteStore(origin, cookies.access, before.actorId, store, favorite === "true", signal)
      : store ? getCustomerFavoriteStore(origin, cookies.access, before.actorId, store, signal)
        : listCustomerFavoriteStores(origin, cookies.access, before.actorId, after ?? undefined, signal))
      .catch(() => null);
    const current = await readCurrentCustomer(config, cookies.access, signal);
    signal.throwIfAborted();
    if (current.actorId !== before.actorId ||
      !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(current.sessionExpiresAt)) > Date.now())) {
      return dispatched ? unknown() : failure(401, "UNAUTHORIZED");
    }
    if (!value || value.actorId !== before.actorId) return dispatched ? unknown() : unavailable();
    return Response.json(value, { headers });
  } catch (cause) {
    if (dispatched) return unknown();
    if (cause instanceof IdentityClientError) {
      if (cause.status === 401 && cause.code === "UNAUTHORIZED") return failure(401, "UNAUTHORIZED");
      if (cause.status === 403 && cause.code === "FORBIDDEN") return failure(403, "FORBIDDEN");
    }
    return unavailable();
  }
}

export const GET = (request: Request) => handle(request, "GET");
export const PUT = (request: Request) => handle(request, "PUT");

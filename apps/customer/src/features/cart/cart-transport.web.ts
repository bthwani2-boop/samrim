import {
  type CustomerCartChange, DshCartError, isDefinitiveCustomerCartRejection, parseCustomerCart, parseCustomerCartMerchandiseEstimate, parseCustomerCartResult,
} from "@bthwani/dsh";
import { discardCustomerResponse, readBoundedCustomerJSON } from "../access/bounded-customer-json.ts";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { createCartTransport } from "./cart-transport-core.ts";

export type { CartReadState, MerchandiseEstimateReadState } from "./cart-transport-core.ts";

async function request<T>(path: string, actor: string, signal: AbortSignal,
  parse: (body: unknown) => T, change?: CustomerCartChange, dispatch?: () => void): Promise<T> {
  signal.throwIfAborted();
  if (change) dispatch?.();
  const reply = await fetch(path, {
    method: change ? "PUT" : "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
    headers: { "X-Customer-Context": encodeURIComponent(actor), ...(change ? { "Content-Type": "application/json" } : {}) },
    ...(change ? { body: JSON.stringify(change) } : {}),
  });
  try {
    signal.throwIfAborted();
    if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw new DshCartError(503, "OWNER_UNAVAILABLE");
    const body = await readBoundedCustomerJSON({ headers: reply.headers, body: reply.body, signal }, 65536);
    signal.throwIfAborted();
    if (reply.status === 200) return parse(body);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !("error" in body) || typeof body.error !== "string") throw new DshCartError(503, "OWNER_UNAVAILABLE");
    const error = new DshCartError(reply.status, body.error);
    if (([401, 403].includes(error.status) && ["UNAUTHORIZED", "FORBIDDEN"].includes(error.code)) || isDefinitiveCustomerCartRejection(error)) throw error;
    throw new DshCartError(503, "OWNER_UNAVAILABLE");
  } finally { discardCustomerResponse(reply); }
}
const path = (store: string) => "/api/customer-auth/cart?storeId=" + encodeURIComponent(store);

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  admit: readCustomerAdmission,
  cart: (store, actor, signal) => request(path(store), actor, signal, value => parseCustomerCart(value, store, actor)),
  estimate: (store, actor, version, signal) => request("/api/customer-auth/cart-estimate?storeId=" +
    encodeURIComponent(store) + "&expectedVersion=" + version, actor, signal,
    value => parseCustomerCartMerchandiseEstimate(value, store, actor, version)),
  replace: (store, actor, change, signal, dispatch) => request(path(store), actor, signal,
    value => parseCustomerCartResult(value, store, actor, change), change, dispatch),
});

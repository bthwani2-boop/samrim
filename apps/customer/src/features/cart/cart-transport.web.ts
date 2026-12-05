import {
  type CustomerCartChange, createBrowserCustomerCommerce, DshCartError, isDefinitiveCustomerCartRejection, parseCustomerCart, parseCustomerCartMerchandiseEstimate, parseCustomerCartResult,
} from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { mutationRecoveryStorage } from "../mutation-recovery/recovery-storage.web.ts";
import { createCartTransport } from "./cart-transport-core.ts";

export type { CartReadState, MerchandiseEstimateReadState } from "./cart-transport-core.ts";

const unavailable = () => new DshCartError(503, "OWNER_UNAVAILABLE");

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
    if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw unavailable();
    // Read failures are revalidated by the admission boundary, not interpreted
    // as Identity errors. Only exact mutation receipts can resolve a command.
    if (reply.status !== 200 && !change) throw unavailable();
    const body = await readBoundedJSON(reply, { direction: "response", signal, maxBytes: reply.status === 200 ? 65536 : 4096, timeoutMs: 2000 });
    signal.throwIfAborted();
    if (reply.status === 200) return parse(body);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !("error" in body) || typeof body.error !== "string") throw unavailable();
    const error = new DshCartError(reply.status, body.error);
    if (isDefinitiveCustomerCartRejection(error)) throw error;
    throw unavailable();
  } finally { discardResponse(reply); }
}
const path = (store: string) => "/api/customer-auth/cart?storeId=" + encodeURIComponent(store);

function directCart(session: VerifiedIdentitySession & { familyId?: string }) {
  if (!session.familyId) throw new DshCartError(401, "UNAUTHORIZED");
  const owner = directCustomerOwnerOrigins();
  return createBrowserCustomerCommerce(owner.identity, owner.dsh, { ...session, familyId: session.familyId });
}

async function transition<T>(session: VerifiedIdentitySession, request: Promise<T>) {
  const value = await request;
  const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
  if (expiresAt === null || expiresAt <= Date.now()) throw unavailable();
  return { value, expiresAt };
}

export const cartCheckoutAvailable = () => !usesDirectCustomerSession();

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  async admit(signal, expected, renew = false) {
    if (!expected) return readCustomerAdmission(signal);
    if (!usesDirectCustomerSession()) {
      if (expected.familyId !== undefined) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
      return readCustomerAdmission(signal);
    }
    if (expected.familyId === undefined) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    const identity = directCustomerSession();
    const family = { actorId: expected.actorId, familyId: expected.familyId };
    const state = renew ? await identity.renew(signal, family) : await identity.observe(signal, family);
    return { enabled: state.enabled, session: state.renewalRequired ? null : state.session };
  },
  cart: (store, actor, signal, session) => usesDirectCustomerSession()
    ? directCart(session).readCart(signal, store)
    : transition(session, request(path(store), actor, signal, value => parseCustomerCart(value, store, actor))),
  estimate: (store, actor, version, signal, session) => usesDirectCustomerSession()
    ? directCart(session).estimateCart(signal, store, version)
    : transition(session, request("/api/customer-auth/cart-estimate?storeId=" + encodeURIComponent(store) + "&expectedVersion=" + version,
      actor, signal, value => parseCustomerCartMerchandiseEstimate(value, store, actor, version))),
  replace: (store, actor, change, signal, dispatch, session) => usesDirectCustomerSession()
    ? directCart(session).replaceCart(signal, store, change, dispatch)
    : transition(session, request(path(store), actor, signal, value => parseCustomerCartResult(value, store, actor, change), change, dispatch)),
}, mutationRecoveryStorage);

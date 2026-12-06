import { createBrowserCustomerCommerce, DshCartError } from "@bthwani/dsh";
import { IdentityClientError, type VerifiedIdentitySession } from "@bthwani/identity";
import { directCustomerOwnerOrigins, readCustomerAdmission, readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { createCartTransport } from "./cart-transport-core.ts";

const recoveryPort = {
  read: async (key: string) => window.localStorage.getItem(key),
  write: async (key: string, value: string) => { window.localStorage.setItem(key, value); },
  remove: async (key: string) => { window.localStorage.removeItem(key); },
  lock: async <T,>(key: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> => {
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, { signal }, () => { signal.throwIfAborted(); return action(); });
  },
  digest: async (value: string) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  },
  randomUUID: () => crypto.randomUUID(),
};

function owner(session: VerifiedIdentitySession & { familyId?: string }) {
  if (!session.familyId) throw new DshCartError(401, "UNAUTHORIZED");
  const origins = directCustomerOwnerOrigins();
  return createBrowserCustomerCommerce(origins.identity, origins.dsh, { ...session, familyId: session.familyId });
}

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  async admit(signal, expected, renew = false) {
    if (!expected) return readCustomerAdmission(signal);
    if (expected.familyId === undefined) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    const state = await readCustomerBrowserAdmission(signal, expected.actorId, expected.familyId, renew);
    return { enabled: state.enabled, session: state.renewalRequired ? null : state.session };
  },
  cart: (store, _actor, signal, session) => owner(session).readCart(signal, store),
  estimate: (store, _actor, version, signal, session) => owner(session).estimateCart(signal, store, version),
  replace: (store, _actor, change, signal, dispatch, session) => owner(session).replaceCart(signal, store, change, dispatch),
}, recoveryPort);

import { createBrowserCustomerCommerce, DshCartError } from "@bthwani/dsh";
import { IdentityClientError, type VerifiedIdentitySession } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { mutationRecoveryStorage } from "../mutation-recovery/recovery-storage.web.ts";
import { createCartTransport } from "./cart-transport-core.ts";

export type { CartReadState, MerchandiseEstimateReadState } from "./cart-transport-core.ts";

function owner(session: VerifiedIdentitySession & { familyId?: string }) {
  if (!session.familyId) throw new DshCartError(401, "UNAUTHORIZED");
  const origins = directCustomerOwnerOrigins();
  return createBrowserCustomerCommerce(origins.identity, origins.dsh, { ...session, familyId: session.familyId });
}

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  async admit(signal, expected, renew = false) {
    if (!expected) return readCustomerAdmission(signal);
    if (expected.familyId === undefined) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    const identity = directCustomerSession();
    const family = { actorId: expected.actorId, familyId: expected.familyId };
    const state = renew ? await identity.renew(signal, family) : await identity.observe(signal, family);
    return { enabled: state.enabled, session: state.renewalRequired ? null : state.session };
  },
  cart: (store, _actor, signal, session) => owner(session).readCart(signal, store),
  estimate: (store, _actor, version, signal, session) => owner(session).estimateCart(signal, store, version),
  replace: (store, _actor, change, signal, dispatch, session) => owner(session).replaceCart(signal, store, change, dispatch),
}, mutationRecoveryStorage);

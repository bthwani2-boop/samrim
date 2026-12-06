import { createBrowserCustomerCommerce, DshCartError } from "@bthwani/dsh";
import { IdentityClientError, type VerifiedIdentitySession } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerAdmission, readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { customerRecoveryStorage } from "../mutation-recovery/recovery-storage.web.ts";
import { createCartTransport } from "./cart-transport-core.ts";

function owner(session: VerifiedIdentitySession & { familyId?: string }) {
  if (!session.familyId) throw new DshCartError(401, "UNAUTHORIZED");
  const origins = customerBrowserOrigins();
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
}, customerRecoveryStorage);

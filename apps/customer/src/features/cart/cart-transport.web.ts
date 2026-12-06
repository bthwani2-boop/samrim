import { createBrowserCustomerCommerce } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { customerRecoveryStorage } from "../mutation-recovery/recovery-storage.web.ts";
import { createCartTransport } from "./cart-operations.ts";

function owner(session: BrowserIdentitySession) {
  const origins = customerBrowserOrigins();
  return createBrowserCustomerCommerce(origins.identity, origins.dsh, session);
}

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  admit: (signal, expected, now) => readCustomerBrowserAdmission(signal, expected?.actorId, expected?.familyId, true, now),
  cart: (store, _actor, signal, session) => owner(session).readCart(signal, store),
  estimate: (store, _actor, version, signal, session) => owner(session).estimateCart(signal, store, version),
  replace: (store, _actor, change, signal, dispatch, session) => owner(session).replaceCart(signal, store, change, dispatch),
}, customerRecoveryStorage);

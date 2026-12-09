import { createBrowserCustomerCommerce, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { mobileRecoveryStorage as customerRecoveryStorage } from "@bthwani/expo-experience/recovery-storage";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { createCartTransport } from "./cart-operations.ts";

function owner(session: BrowserIdentitySession) {
  const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  return createBrowserCustomerCommerce(identityOrigin, dshOrigin, session);
}

export const { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } = createCartTransport({
  admit: (signal, expected, now) => readCustomerBrowserAdmission(signal, expected?.actorId, expected?.familyId, true, now),
  cart: (store, _actor, signal, session) => owner(session).readCart(signal, store),
  estimate: (store, _actor, version, signal, session) => owner(session).estimateCart(signal, store, version),
  replace: (store, _actor, change, signal, dispatch, session) => owner(session).replaceCart(signal, store, change, dispatch),
}, customerRecoveryStorage);

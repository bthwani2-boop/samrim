import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { wltDevelopmentBrowserOrigin } from "@bthwani/wlt";

// Expo owns public environment substitution; each service SDK owns endpoint admission.
export function customerBrowserOrigins() {
  return {
    identity: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? identityDevelopmentBrowserOrigin,
    dsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? dshDevelopmentBrowserOrigin,
    wlt: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? wltDevelopmentBrowserOrigin,
  };
}

import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";

// Expo owns public environment substitution; each service SDK owns endpoint admission.
export function customerBrowserOrigins() {
  return {
    identity: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? identityDevelopmentBrowserOrigin,
    dsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? dshDevelopmentBrowserOrigin,
  };
}

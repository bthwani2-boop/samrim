import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { wltDevelopmentBrowserOrigin } from "@bthwani/wlt";
/** Isolated development presentation topology; owner APIs independently authorize requests. */
export const operatorBrowserOrigin = "http://localhost:13000";
export const operatorOwnerOrigins = Object.freeze({
  identity: identityDevelopmentBrowserOrigin,
  dsh: dshDevelopmentBrowserOrigin,
  wlt: wltDevelopmentBrowserOrigin,
});

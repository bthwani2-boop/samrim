import { IdentityClientError } from "@bthwani/identity";
import type { withVerifiedCaptainOwner as nativeOwner } from "./admission-transport.ts";
import { captainBrowserOwnerConfiguration } from "./browser-owner-configuration.ts";
import { createCaptainBrowserAdmission } from "./captain-browser-admission.ts";

const owner = createCaptainBrowserAdmission(
  captainBrowserOwnerConfiguration.identityOrigin,
  captainBrowserOwnerConfiguration.dshOrigin,
);
export const { read: readCaptainAdmission, requestCode: requestCaptainPhoneCode,
  verify: verifyCaptainCode, leave: leaveCaptainAdmission } = owner;

// Browser credentials are never exposed as native bearers. This operation
// boundary refuses native-only callers; browser owner operations require
// their own exact grant contracts.
export const withVerifiedCaptainOwner: typeof nativeOwner = async () => {
  throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
};

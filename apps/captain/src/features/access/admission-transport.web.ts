import { IdentityClientError } from "@bthwani/identity";
import type { withVerifiedCaptainOwner as nativeOwner } from "./admission-transport.ts";
import { createCaptainBrowserAdmission } from "./captain-browser-admission.ts";
import { captainOwnerConfiguration } from "./owner-configuration.ts";

const config = captainOwnerConfiguration("web");
const owner = createCaptainBrowserAdmission(
  config.identityOrigin,
  config.dshOrigin,
);
export const { read: readCaptainAdmission, requestCode: requestCaptainPhoneCode,
  verify: verifyCaptainCode, leave: leaveCaptainAdmission } = owner;

// Browser credentials are never exposed as native bearers. This operation
// boundary refuses native-only callers; browser owner operations require
// their own exact grant contracts.
export const withVerifiedCaptainOwner: typeof nativeOwner = async () => {
  throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
};

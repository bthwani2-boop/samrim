import { IdentityClientError } from "@bthwani/identity";
import type { withVerifiedCaptainOwner as nativeOwner } from "./admission-transport.ts";
import { createCaptainBrowserAdmission } from "./captain-browser-admission.ts";

const owner = createCaptainBrowserAdmission(
  process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
  process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
);
export const { read: readCaptainAdmission, requestCode: requestCaptainPhoneCode,
  verify: verifyCaptainCode, leave: leaveCaptainAdmission } = owner;

// Browser credentials are never exposed as native bearers. This operation
// boundary refuses native-only callers; browser owner operations require
// their own exact grant contracts.
export const withVerifiedCaptainOwner: typeof nativeOwner = async () => {
  throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
};

import { resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { createCaptainBrowserAdmission } from "./browser-admission.ts";

const owner = createCaptainBrowserAdmission(
  resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN),
  resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN),
);
export const { read: readCaptainAdmission, requestCode: requestCaptainPhoneCode,
  verify: verifyCaptainCode, leave: leaveCaptainAdmission } = owner;

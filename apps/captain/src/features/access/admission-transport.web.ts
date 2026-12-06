import { createCaptainBrowserAdmission } from "./captain-browser-admission.ts";
import { captainOwnerConfiguration } from "./owner-configuration.ts";

const config = captainOwnerConfiguration("web");
const owner = createCaptainBrowserAdmission(
  config.identityOrigin,
  config.dshOrigin,
);
export const { read: readCaptainAdmission, requestCode: requestCaptainPhoneCode,
  verify: verifyCaptainCode, leave: leaveCaptainAdmission } = owner;

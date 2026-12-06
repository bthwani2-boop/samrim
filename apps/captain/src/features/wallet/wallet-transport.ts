import { Platform } from "react-native";
import { withVerifiedCaptainOwner } from "../access/admission-transport";
import type { CaptainSessionView } from "../access/captain-session.ts";
import { captainOwnerConfiguration } from "../access/owner-configuration";
import { createNativeCaptainWalletReaders } from "./wallet-native-readers.ts";

/** Native framework composition: only this platform installs native credentials. */
export function createCaptainWalletReaders(session: CaptainSessionView, familyId: string | undefined) {
  return createNativeCaptainWalletReaders(session, familyId, captainOwnerConfiguration(Platform.OS, __DEV__).wltOrigin, withVerifiedCaptainOwner);
}

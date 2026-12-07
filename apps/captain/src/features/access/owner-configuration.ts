import { isolatedNativeDshOrigin } from "@bthwani/dsh";
import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";

type OwnerConfiguration = Readonly<{
  platform: string;
  identityOrigin: string | undefined;
  dshOrigin: string;
  wltOrigin: string | undefined;
}>;
// Expo substitutes explicit environment settings. SDKs admit the native
// credential destinations once, here, before private consumers are created.
export function captainOwnerConfiguration(platform: string, development = false): OwnerConfiguration {
  const identity = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN;
  const dsh = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN;
  // Captain does not have positive native device classification. Only the
  // exact SDK-owned DSH/WLT ADB reverse pairs are admitted. Identity retains
  // its independent installed-credential recovery contract.
  const identityOrigin = platform === "android" && development === true
    ? isolatedIdentityStorageOrigin(identity, "http") ?? undefined : undefined;
  return Object.freeze({
    platform,
    identityOrigin,
    dshOrigin: isolatedNativeDshOrigin(platform, undefined, identityOrigin, dsh, development) ?? "",
    wltOrigin: isolatedNativeWltOrigin(platform, undefined, identityOrigin, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN, development) ?? undefined,
  });
}

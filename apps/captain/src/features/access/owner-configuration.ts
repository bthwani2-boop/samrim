import { dshDevelopmentBrowserOrigin, isolatedNativeDshOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin, isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { isolatedNativeWltOrigin, wltDevelopmentBrowserOrigin } from "@bthwani/wlt";

type OwnerConfiguration = Readonly<{
  platform: string;
  identityOrigin: string | undefined;
  dshOrigin: string;
  wltOrigin: string | undefined;
  publicDshOrigin: string;
}>;
type BrowserConfiguration = OwnerConfiguration & Readonly<{
  platform: "web";
  identityOrigin: string;
  wltOrigin: string;
}>;

// Expo substitutes explicit environment settings. SDKs admit the native
// credential destinations once, here, before private consumers are created.
// Anonymous contact intake has an independent DSH audience, not an Identity
// session prerequisite. It retains the SDK's anonymous request admission.
export function captainOwnerConfiguration(platform: "web", development?: boolean): BrowserConfiguration;
export function captainOwnerConfiguration(platform: string, development?: boolean): OwnerConfiguration;
export function captainOwnerConfiguration(platform: string, development = false): OwnerConfiguration {
  if (platform === "web") {
    const dshOrigin = process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? dshDevelopmentBrowserOrigin;
    return Object.freeze({
      platform,
      identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? identityDevelopmentBrowserOrigin,
      dshOrigin,
      wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? wltDevelopmentBrowserOrigin,
      publicDshOrigin: dshOrigin,
    });
  }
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
    publicDshOrigin: dsh ?? "",
  });
}

import { isolatedIdentityStorageOrigin } from "@bthwani/identity";

type OwnerConfiguration = Readonly<{
  platform: string;
  development: boolean;
  identityOrigin: string | undefined;
  dshOrigin: string;
  wltOrigin: string | undefined;
}>;
type BrowserConfiguration = OwnerConfiguration & Readonly<{
  platform: "web";
  identityOrigin: string;
  wltOrigin: string;
}>;

// Expo owns public environment substitution. Every Captain consumer uses
// this selection, including universal screens; the SDKs retain endpoint
// admission and actor/grant authority. Browser and native trust contexts
// must never fall back to each other's configured addresses.
export function captainOwnerConfiguration(platform: "web", development?: boolean): BrowserConfiguration;
export function captainOwnerConfiguration(platform: string, development?: boolean): OwnerConfiguration;
export function captainOwnerConfiguration(platform: string, development = false): OwnerConfiguration {
  if (platform === "web") {
    return Object.freeze({
      platform, development,
      identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
      dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
      wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? "http://wlt.bthwani.localhost:3213",
    });
  }
  return Object.freeze({
    platform, development,
    identityOrigin: isolatedIdentityStorageOrigin(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN) ?? undefined,
    dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN ?? "",
    wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN,
  });
}

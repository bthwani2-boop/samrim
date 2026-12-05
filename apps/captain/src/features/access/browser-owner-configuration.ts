/** Browser endpoint configuration only; the owner SDKs admit each origin. */
export const captainBrowserOwnerConfiguration = Object.freeze({
  identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
  dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
  wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? "http://wlt.bthwani.localhost:3213",
});

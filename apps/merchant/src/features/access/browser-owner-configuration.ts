export function merchantBrowserOrigins() {
  return {
    identity: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
    dsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
    wlt: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? "http://wlt.bthwani.localhost:3213",
  };
}

import { isolatedIdentityStorageOrigin } from "@bthwani/identity";

/** One explicit isolated HTTP address contract for WLT selection and exchange.
 * The valid default port is intentional; input is never coerced or repaired.
 */
export function isolatedWltAddress(origin: unknown): { host: "127.0.0.1" | "10.0.2.2"; port: number } | null {
  if (typeof origin !== "string") return null;
  const match = /^http:\/\/(127\.0\.0\.1|10\.0\.2\.2):([1-9][0-9]{0,4})$/.exec(origin);
  if (!match || match[0] !== origin) return null;
  const host = match[1];
  const port = Number(match[2]);
  return (host === "127.0.0.1" || host === "10.0.2.2") && port <= 65535 ? { host, port } : null;
}

// One native development connection for the WLT owner. ADB reverse and the
// verified emulator alias select transport only; WLT independently admits the
// actor, operation and Store. The command contracts do not grant money access
// merely because the device can reach the owner.
export function isolatedNativeWltOrigin(
  platform: string, isDevice: boolean | null | undefined,
  identityOrigin: string | undefined, wltOrigin: string | undefined,
  development: boolean,
): string | null {
  if (platform !== "android" || development !== true || typeof wltOrigin !== "string") return null;
  const identity = isolatedIdentityStorageOrigin(identityOrigin, "http");
  const wallet = isolatedWltAddress(wltOrigin);
  if (identity === null || wallet === null) return null;
  const identityAddress = new URL(identity);
  if (identityAddress.hostname === "127.0.0.1" && identityAddress.port === "3211" &&
      wallet.host === "127.0.0.1" && wallet.port === 3213) return wltOrigin;
  return isDevice === false && identityAddress.hostname === "10.0.2.2" &&
    wallet.host === "10.0.2.2" && Number(identityAddress.port) !== wallet.port ? wltOrigin : null;
}

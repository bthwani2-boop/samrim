import { parseExplicitHttpOrigin } from "@bthwani/http-json";
import { isolatedNativeOwnerOrigin } from "@bthwani/identity";

/** WLT admits explicit port 80 as well as nondefault native HTTP ports.
 * The shared wire parser owns exact origin spelling; the finance owner
 * retains its allowed hosts and command admission.
 */
export function isolatedWltAddress(origin: unknown): { host: "127.0.0.1" | "10.0.2.2"; port: number } | null {
  const url = parseExplicitHttpOrigin(origin, false, true);
  if (!url || (url.hostname !== "127.0.0.1" && url.hostname !== "10.0.2.2")) return null;
  return { host: url.hostname, port: Number(url.port || "80") };
}

/** Select the WLT listener through the original Identity-bound native topology. */
export function isolatedNativeWltOrigin(
  platform: string, isDevice: boolean | null | undefined,
  identityOrigin: string | undefined, wltOrigin: string | undefined,
  development: boolean,
): string | null {
  return isolatedNativeOwnerOrigin(platform, isDevice, identityOrigin, wltOrigin, development, 3213, true);
}

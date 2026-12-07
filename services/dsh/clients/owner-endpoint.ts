import { parseExplicitHttpOrigin } from "@bthwani/http-json";
import { isolatedNativeOwnerOrigin } from "@bthwani/identity";
import { DshPublicError } from "./owner-error.ts";

/** Default direct browser origin for isolated development; SDK admission remains independent. */
export const dshDevelopmentBrowserOrigin = "http://dsh.bthwani.localhost:3212";

/** Resolve an explicit browser build setting; dispatch separately admits the destination. */
export function resolveDshBrowserOrigin(configured: string | undefined): string {
  return configured === undefined ? dshDevelopmentBrowserOrigin : configured;
}

export function browserDshOriginAdmitted(origin: unknown): origin is string {
  return parseExplicitHttpOrigin(origin)?.hostname === "dsh.bthwani.localhost";
}

/** Admit a serialized HTTP(S) origin, optionally followed by one root slash.
 * Preserve the original wire form and distinguish owner transport from a
 * public Customer link. The canonical Customer development site is a link
 * destination only; it must never receive DSH requests or native credentials.
 */
export function configuredOrigin(value: unknown, audience: "owner" | "anonymous-owner" | "storefront" = "owner"): URL {
  if (value === "") throw new DshPublicError(0, "DSH_ENDPOINT_NOT_CONFIGURED");
  if (typeof value !== "string") throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  let root: URL;
  try {
    root = new URL(value);
  } catch {
    throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  }
  const canonical = value === root.origin || value === `${root.origin}/`;
  const local = root.hostname === "localhost" || root.hostname === "127.0.0.1";
  const development = audience === "storefront"
    ? local || root.origin === "http://customer.bthwani.localhost:8081"
    : local || root.hostname === "10.0.2.2" || (audience === "anonymous-owner" && browserDshOriginAdmitted(value));
  const admitted = root.protocol === "https:" || (root.protocol === "http:" && development);
  if (!canonical || root.port === "0" || !admitted) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  return root;
}

/** Exact isolated DSH HTTP origin; never coerce or normalize an input. */
export function isIsolatedDshOrigin(value: unknown, audience: "ip-only" | "local" = "ip-only"): value is string {
  const root = parseExplicitHttpOrigin(value);
  return root !== null && (root.hostname === "127.0.0.1" || root.hostname === "10.0.2.2" ||
    (audience === "local" && root.hostname === "localhost"));
}

/** Native isolated-development owner selection. The fixed loopback pair is
 * the same-port ADB reverse topology on a physical device or emulator.
 * Device classification is immaterial for that exact pair; it never selects
 * a different destination or grants authority.
 * The emulator host alias requires positive emulator evidence.
 * Selecting an endpoint never grants actor or operation authority.
 */
export function isolatedNativeDshOrigin(
  platform: string,
  physical: boolean | null | undefined,
  identity: string | undefined,
  owner: string | undefined,
  development: boolean,
): string | null {
  return isolatedNativeOwnerOrigin(platform, physical, identity, owner, development, 3212);
}

/** Compose an owner-relative path without ever resolving untrusted data as
 * an authority. The caller's route-specific admission still owns selectors.
 * Do not normalize dot segments or accept alternate URL forms.
 */
export function endpoint(baseUrl: string, path: string, audience: "owner" | "anonymous-owner" = "owner"): URL {
  const root = configuredOrigin(baseUrl, audience);
  if (typeof path !== "string") throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  const separator = path.indexOf("?");
  const pathname = separator === -1 ? path : path.slice(0, separator);
  const search = separator === -1 ? "" : path.slice(separator);
  if (!pathname.startsWith("/") || pathname.startsWith("//") || path.includes("\\") ||
    path.includes("#") || Array.from(path).some(character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    /(^|\/)(?:\.|%2e){1,2}(\/|$)/i.test(pathname)) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  if (audience === "anonymous-owner" && !pathname.startsWith("/v1/public/") && pathname !== "/v1/captain-interest") {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  // The URL already has the admitted scheme, host and port. Only path and
  // query slots can be populated by resource selectors; never reparse them
  // as a relative/absolute URL that can affect the network destination.
  root.pathname = pathname;
  root.search = search;
  return root;
}

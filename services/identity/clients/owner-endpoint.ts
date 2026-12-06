import { parseExplicitHttpOrigin } from "@bthwani/http-json";
import { browserOwnerOperations, identityOperations } from "./generated/identity-operations.ts";
import type { IdentityRole } from "./identity-evidence.ts";
import { IdentityClientError, type Method } from "./owner-response.ts";

/** Default direct browser origin for isolated development; SDK admission remains independent. */
export const identityDevelopmentBrowserOrigin = "http://identity.bthwani.localhost:3211";

export type BrowserOwnerOperation = keyof typeof browserOwnerOperations;
export function browserOwnerOperationAdmits(value: unknown, role: IdentityRole): boolean {
  if (typeof value !== "string" || !Object.hasOwn(browserOwnerOperations, value)) return false;
  const allowed: readonly string[] = browserOwnerOperations[value as BrowserOwnerOperation].roles;
  return allowed.includes(role);
}

/** The isolated phone browser topology uses distinct role and owner hosts.
 * These origins never admit native credential storage or bearer transport.
 */
export function isolatedRoleBrowserOrigins(
  rawBrowser: unknown, rawIdentity: unknown,
): Readonly<{ browser: string; identity: string }> | null {
  const browser = parseExplicitHttpOrigin(rawBrowser);
  const identity = parseExplicitHttpOrigin(rawIdentity);
  if (!browser || !identity ||
      !["customer.bthwani.localhost", "merchant.bthwani.localhost", "captain.bthwani.localhost"].includes(browser.hostname) ||
      identity.hostname !== "identity.bthwani.localhost" || browser.port === identity.port) return null;
  return { browser: browser.origin, identity: identity.origin };
}

export function endpoint(origin: string, path: string, method: Method, bearer: string | null): URL {
  if (typeof origin !== "string") {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_INVALID");
  }
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_INVALID");
  }

  // Admit the configured origin as written, not a normalized alias.
  const localHttp = base.protocol === "http:" &&
    ["localhost", "127.0.0.1", "10.0.2.2"].includes(base.hostname);
  // The role-host transition is admitted only for the already contracted
  // anonymous challenge. Never expose native proof verification or a bearer
  // to the new browser origin through this transport.
  const anonymousBrowserChallenge = method === "POST" && bearer === null &&
    path === identityOperations.issueCustomerPhoneChallenge.path &&
    isolatedRoleBrowserOrigins(globalThis.location?.origin, origin) !== null;
  const reservedBrowserHost = base.hostname === "identity.bthwani.localhost";
  if (base.port === "0" || (reservedBrowserHost && !anonymousBrowserChallenge) ||
      !(base.protocol === "https:" || localHttp || anonymousBrowserChallenge) ||
      (origin !== base.origin && origin !== base.origin + "/")) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }

  // Generated Identity operations and validated permission identifiers use
  // literal ASCII segments only. No query, fragment or encoded route alias.
  if (typeof path !== "string" || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path)) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }
  const target = new URL(path, base);
  if (target.href !== base.origin + path) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }
  return target;
}

export function browserRoleOrigin(baseUrl: string, role: IdentityRole): string | null {
  // Preserve the original Operator relying-party origin. This SDK boundary
  // cannot issue a session; Identity must independently admit its cookies.
  if (role === "operator") {
    if (globalThis.location?.origin !== "http://localhost:13000") return null;
    const owner = parseExplicitHttpOrigin(baseUrl);
    return owner?.hostname === "identity.bthwani.localhost" && owner.port !== "13000" ? owner.origin : null;
  }
  if (role !== "customer" && role !== "merchant" && role !== "captain") return null;
  const origins = isolatedRoleBrowserOrigins(globalThis.location?.origin, baseUrl);
  return origins && new URL(origins.browser).hostname === role + ".bthwani.localhost" ? origins.identity : null;
}

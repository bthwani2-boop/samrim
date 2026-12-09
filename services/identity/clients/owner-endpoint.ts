import { parseExplicitHttpOrigin } from "@bthwani/http-json";
import type { BrowserOperatorWorkspaceAccess } from "./browser-sessions.ts";
import { browserOwnerOperations, identityOperations } from "./generated/identity-operations.ts";
import type { IdentityRole } from "./identity-evidence.ts";
import { IdentityClientError, type Method } from "./owner-response.ts";

/** Default direct browser origin for isolated development; SDK admission remains independent. */
export const identityDevelopmentBrowserOrigin = "http://identity.bthwani.localhost:3211";

/** Resolve an explicit browser build setting; dispatch separately admits the destination. */
export function resolveIdentityBrowserOrigin(configured: string | undefined): string {
  return configured === undefined ? identityDevelopmentBrowserOrigin : configured;
}

export type BrowserOwnerOperation = keyof typeof browserOwnerOperations;
export function browserOwnerOperationAdmits(value: unknown, role: IdentityRole): boolean {
  if (typeof value !== "string" || !Object.hasOwn(browserOwnerOperations, value)) return false;
  const allowed: readonly string[] = browserOwnerOperations[value as BrowserOwnerOperation].roles;
  return allowed.includes(role);
}

/** Presentation hint from the verified workspace snapshot and the generated
 * owner contract. Identity and the destination still authorize every request. */
export function operatorOperationScopesPresent(access: BrowserOperatorWorkspaceAccess, operation: BrowserOwnerOperation): boolean {
  return access.session.role === "operator" && browserOwnerOperationAdmits(operation, "operator") &&
    browserOwnerOperations[operation].permissions.every(permission => access.grants.some(grant => grant === permission));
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

/** One Identity-bound Android connection topology. The consuming owner
 * supplies its admitted ADB port and explicit default-port contract.
 * Native connection selection never establishes actor or operation authority. */
export function isolatedNativeOwnerOrigin(
  platform: string, physical: boolean | null | undefined,
  identity: string | undefined, owner: string | undefined, development: boolean,
  ownerPort: number, allowOwnerDefaultPort = false,
): string | null {
  if (platform !== "android" || development !== true ||
      (physical !== true && physical !== false && physical !== null && physical !== undefined) ||
      !Number.isInteger(ownerPort) || ownerPort <= 0 || ownerPort > 65535 || ownerPort === 3211) return null;
  const identityAddress = parseExplicitHttpOrigin(identity);
  const ownerAddress = parseExplicitHttpOrigin(owner, false, allowOwnerDefaultPort);
  if (!identityAddress || !ownerAddress || typeof owner !== "string") return null;
  const selectedPort = Number(ownerAddress.port || "80");
  if (identityAddress.hostname === "127.0.0.1" && identityAddress.port === "3211" &&
      ownerAddress.hostname === "127.0.0.1" && selectedPort === ownerPort) return owner;
  return physical === false && identityAddress.hostname === "10.0.2.2" &&
    ownerAddress.hostname === "10.0.2.2" && Number(identityAddress.port) !== selectedPort ? owner : null;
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

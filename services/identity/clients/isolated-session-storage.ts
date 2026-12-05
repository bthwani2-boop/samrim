import { IdentityClientError, isIdentityActorId, isIdentityCredential, isolatedRoleBrowserOrigins } from "./transport.ts";

type Storage = Readonly<{
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}>;

// Local owner endpoints are distinct credential contexts. Reject aliases.
export function isolatedIdentityStorageOrigin(
  raw: unknown, transport: "http" | "http-or-https" = "http-or-https",
): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const url = new URL(raw);
    return raw === url.origin && Number(url.port) > 0 &&
      (url.protocol === "http:" || (transport === "http-or-https" && url.protocol === "https:")) &&
      ["localhost", "127.0.0.1", "10.0.2.2"].includes(url.hostname) ? raw : null;
  } catch {
    return null;
  }
}

// The isolated host topology uses distinct listeners for the application and
// Identity. Host aliases must not evade that check. This is configuration
// admission, not proof of credential isolation or browser authorization.
export function isolatedIdentityBrowserOrigins(
  rawBrowser: unknown, rawIdentity: unknown,
): Readonly<{ browser: string; identity: string }> | null {
  const roleHosts = isolatedRoleBrowserOrigins(rawBrowser, rawIdentity);
  if (roleHosts !== null) return roleHosts;
  const browser = isolatedIdentityStorageOrigin(rawBrowser, "http");
  const identity = isolatedIdentityStorageOrigin(rawIdentity, "http");
  if (browser === null || identity === null) return null;
  const app = new URL(browser);
  const owner = new URL(identity);
  if (app.hostname === "10.0.2.2" || owner.hostname === "10.0.2.2" ||
      app.port === owner.port) return null;
  return { browser, identity };
}

// One injective ASCII namespace for installed secure storage and HttpOnly cookies.
export function isolatedIdentityCredentialKey(raw: string | null | undefined, key: string): string {
  const origin = isolatedIdentityStorageOrigin(raw);
  if (origin === null || !/^[A-Za-z0-9_.-]+$/.test(key)) {
    throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  }
  const scope = Array.from(origin, char => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return "identity." + scope + "." + key;
}

export function bindIsolatedIdentityStorage(raw: string | null | undefined, storage: Storage): Storage {
  return {
    async get(key) { return storage.get(isolatedIdentityCredentialKey(raw, key)); },
    async put(key, value) { await storage.put(isolatedIdentityCredentialKey(raw, key), value); },
    async remove(key) { await storage.remove(isolatedIdentityCredentialKey(raw, key)); },
  };
}

/** An encoded actor is an expectation, never an authentication credential. */
export function parseIdentityActorExpectation(encoded: unknown): string | null {
  if (typeof encoded !== "string" || !encoded) return null;
  try {
    const actor = decodeURIComponent(encoded);
    return isIdentityActorId(actor) && encodeURIComponent(actor) === encoded ? actor : null;
  } catch {
    return null;
  }
}

// The local HttpOnly cookie representation retains the admitted owner and
// expected actor after access expiry; it cannot grant identity authority.
export function encodeIsolatedIdentityCookieCredential(origin: string, token: string, actorId: string): string {
  if (!isolatedIdentityStorageOrigin(origin, "http") || !isIdentityCredential(token) || !isIdentityActorId(actorId)) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  return token + "|" + encodeURIComponent(origin) + "|" + encodeURIComponent(actorId);
}

export function parseIsolatedIdentityCookieCredential(value: unknown, origin: string): Readonly<{token: string; actorId: string}> | null {
  if (typeof value !== "string" || !isolatedIdentityStorageOrigin(origin, "http")) return null;
  const fields = value.split("|");
  const [token, encodedOrigin, encodedActor] = fields;
  if (fields.length !== 3 || !isIdentityCredential(token) || encodedOrigin !== encodeURIComponent(origin)) return null;
  const actorId = parseIdentityActorExpectation(encodedActor);
  return actorId === null ? null : {token, actorId};
}

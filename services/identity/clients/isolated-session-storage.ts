import { IdentityClientError } from "./transport.ts";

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
    return raw === url.origin && url.port &&
      (url.protocol === "http:" || (transport === "http-or-https" && url.protocol === "https:")) &&
      ["localhost", "127.0.0.1", "10.0.2.2"].includes(url.hostname) ? raw : null;
  } catch {
    return null;
  }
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

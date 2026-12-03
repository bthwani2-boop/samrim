import { isIdentityCredential, isolatedIdentityCredentialKey, parseIsolatedIdentityCookieCredential } from "@bthwani/identity";

export function customerCookieName(owner: string): string {
  return isolatedIdentityCredentialKey(owner, "bthwani_customer_auth");
}
export function customerRefreshCookieName(owner: string): string {
  return customerCookieName(owner) + ".refresh";
}

export type CustomerCookies = Readonly<{ access: string | null; refresh: string | null; actorId: string | null }>;
type Saved = Readonly<{token: string; actorId: string | null}>;

export function readCustomerCookies(request: Request, owner: string): CustomerCookies | null {
  const accessName = customerCookieName(owner), refreshName = customerRefreshCookieName(owner);
  const header = request.headers.get("Cookie") ?? "";
  if (header.length > 8192) return null;
  const values = new Map<string, Saved>();
  for (const field of header.split(";")) {
    const index = field.indexOf("=");
    const name = (index < 0 ? field : field.slice(0, index)).trim();
    if (name !== accessName && name !== refreshName) continue;
    const value = index < 0 ? "" : field.slice(index + 1).trim();
    // Retain existing bare credentials only for verified, scoped transition.
    // A bare refresh never authorizes an unbound renewal.
    const parsed = isIdentityCredential(value) ? {token: value, actorId: null} :
      parseIsolatedIdentityCookieCredential(value, owner);
    if (values.has(name) || !parsed) return null;
    values.set(name, parsed);
  }
  const access = values.get(accessName), refresh = values.get(refreshName);
  if (access && refresh && access.actorId !== refresh.actorId) return null;
  return { access: access?.token ?? null, refresh: refresh?.token ?? null, actorId: access?.actorId ?? refresh?.actorId ?? null };
}

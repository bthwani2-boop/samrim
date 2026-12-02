import { isIdentityCredential, isolatedIdentityCredentialKey } from "@bthwani/identity";

export function customerCookieName(owner: string): string {
  return isolatedIdentityCredentialKey(owner, "bthwani_customer_auth");
}
export function customerRefreshCookieName(owner: string): string {
  return customerCookieName(owner) + ".refresh";
}

export type CustomerCookies = Readonly<{ access: string | null; refresh: string | null }>;

export function readCustomerCookies(request: Request, owner: string): CustomerCookies | null {
  const accessName = customerCookieName(owner), refreshName = customerRefreshCookieName(owner);
  const header = request.headers.get("Cookie") ?? "";
  if (header.length > 8192) return null;
  const values = new Map<string, string>();
  for (const field of header.split(";")) {
    const index = field.indexOf("=");
    const name = (index < 0 ? field : field.slice(0, index)).trim();
    if (name !== accessName && name !== refreshName) continue;
    const value = index < 0 ? "" : field.slice(index + 1).trim();
    if (values.has(name) || !isIdentityCredential(value)) return null;
    values.set(name, value);
  }
  return { access: values.get(accessName) ?? null, refresh: values.get(refreshName) ?? null };
}

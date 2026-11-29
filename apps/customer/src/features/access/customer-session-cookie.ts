/** Server-side cookie envelope. Identity alone issues credentials. */
export const customerCookieName = "bthwani_customer_auth";
export const customerRefreshCookieName = customerCookieName + ".refresh";
const opaque = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export type CustomerCookies = Readonly<{ access: string | null; refresh: string | null }>;

export function readCustomerCookies(request: Request): CustomerCookies | null {
  const header = request.headers.get("Cookie") ?? "";
  if (header.length > 8192) return null;
  const values = new Map<string, string>();
  for (const field of header.split(";")) {
    const index = field.indexOf("=");
    const name = (index < 0 ? field : field.slice(0, index)).trim();
    if (name !== customerCookieName && name !== customerRefreshCookieName) continue;
    const value = index < 0 ? "" : field.slice(index + 1).trim();
    if (values.has(name) || !opaque.test(value)) return null;
    values.set(name, value);
  }
  return { access: values.get(customerCookieName) ?? null, refresh: values.get(customerRefreshCookieName) ?? null };
}

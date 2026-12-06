import { type BrowserIdentitySession, createBrowserIdentitySession, IdentityClientError, isIdentityActorId } from "@bthwani/identity";

export function directCustomerOwnerOrigins() {
  return {
    identity: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
    dsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
    wlt: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? "http://wlt.bthwani.localhost:3213",
  };
}

export function directCustomerSession() {
  const identity = createBrowserIdentitySession(directCustomerOwnerOrigins().identity, "customer");
  if (!identity.configured()) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  return identity;
}

export async function readCustomerAdmission(signal: AbortSignal): Promise<{ enabled: boolean; session: BrowserIdentitySession | null }> {
  const { enabled, session, renewalRequired } = await directCustomerSession().renew(signal);
  return { enabled, session: renewalRequired ? null : session };
}

export async function requestCustomerCode(phone: string, signal: AbortSignal): Promise<string> {
  return directCustomerSession().requestCode(phone, signal);
}

export async function verifyCustomerCode(ticket: string, code: string, signal: AbortSignal): Promise<BrowserIdentitySession> {
  return directCustomerSession().verify(ticket, code, signal);
}

export async function signOutCustomer(signal: AbortSignal, expectedActorId: string, expectedFamilyId?: string): Promise<void> {
  if (!isIdentityActorId(expectedActorId)) throw new IdentityClientError(409, "CUSTOMER_CONTEXT_CHANGED");
  if (!expectedFamilyId) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
  return directCustomerSession().leave(signal, { actorId: expectedActorId, familyId: expectedFamilyId });
}

import { type BrowserIdentitySession, createBrowserIdentitySession, IdentityClientError, isIdentityActorId, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserState, requireCustomerBrowserState } from "./customer-owner-session.ts";
import type { OwnerOperationClock } from "./owner-operation-lifetime.ts";

function directCustomerSession() {
  const identity = createBrowserIdentitySession(resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN), "customer");
  if (!identity.configured()) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  return identity;
}

export function readCustomerBrowserAdmission(signal: AbortSignal, actor?: string, familyId?: string, renew = false, now?: OwnerOperationClock) {
  return requireCustomerBrowserState(directCustomerSession(), signal, actor, familyId, renew, now);
}

export async function readCustomerAdmission(signal: AbortSignal): Promise<{ enabled: boolean; session: BrowserIdentitySession | null }> {
  const { enabled, session, renewalRequired } = await readCustomerBrowserState(directCustomerSession(), signal, undefined, undefined, true);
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

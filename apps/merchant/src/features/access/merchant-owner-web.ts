import { browserDshOriginAdmitted, createBrowserEmployees, createBrowserMerchantCatalog, createBrowserMerchantCatalogImport, createBrowserMerchantRegistration, createBrowserMerchantStoreProfile, createBrowserStoreAvailability, DshPublicError, isPublicId, readBrowserMerchantDSHStanding } from "@bthwani/dsh";
import { createBrowserIdentitySession, IdentityClientError, isIdentityActorId } from "@bthwani/identity";
import { createBrowserMerchantAgreement, WltReadError } from "@bthwani/wlt";
import { type MerchantPublicLinkTarget, verifyMerchantPublicLink } from "../stores/merchant-public-link-proof.ts";
import type { MerchantSession } from "./entry-access.ts";

function usesDirectMerchantSession() {
  return /^http:\/\/merchant\.bthwani\.localhost:/.test(globalThis.location?.origin ?? "");
}
function directMerchantOrigins() {
  return {
    identity: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN ?? "http://identity.bthwani.localhost:3211",
    dsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN ?? "http://dsh.bthwani.localhost:3212",
    wlt: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN ?? "http://wlt.bthwani.localhost:3213",
  };
}
function directIdentity() { return createBrowserIdentitySession(directMerchantOrigins().identity, "merchant"); }

/** Financial consumers share the exact already-admitted workspace session.
 * The public WLT SDK owns the grant, request and receipt semantics. */
export function directMerchantAgreement(actorId: string, session?: MerchantSession) {
  if (!usesDirectMerchantSession() || !session?.familyId || session.actorId !== actorId || session.role !== "merchant") {
    throw new WltReadError(401);
  }
  const { identity, wlt } = directMerchantOrigins();
  return createBrowserMerchantAgreement(identity, wlt, { ...session, familyId: session.familyId });
}

export async function readBrowserAdmission(signal: AbortSignal): Promise<{ enabled: boolean; session: MerchantSession | null }> {
  const identity = directIdentity();
  if (!identity.configured()) return { enabled: false, session: null };
  const state = await identity.renew(signal);
  if (state.renewalRequired) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
  return { enabled: state.enabled, session: state.session };
}

function requireProfileScope(storeId: string, actorId: string) {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
}

export function directMerchantStoreProfile(actorId: string, session?: MerchantSession) {
  if (!session?.familyId || session.actorId !== actorId || session.role !== "merchant") {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  const { identity, dsh } = directMerchantOrigins();
  return createBrowserMerchantStoreProfile(identity, dsh, { ...session, familyId: session.familyId });
}

export function directMerchantAvailability(actorId: string, session?: MerchantSession) {
  if (!session?.familyId || session.actorId !== actorId || session.role !== "merchant") {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  const { identity, dsh } = directMerchantOrigins();
  return createBrowserStoreAvailability(identity, dsh, { ...session, familyId: session.familyId });
}

export function directMerchantRegistration(actorId: string, session?: MerchantSession) {
  if (!session?.familyId || session.actorId !== actorId || session.role !== "merchant") {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  const { identity, dsh } = directMerchantOrigins();
  return createBrowserMerchantRegistration(identity, dsh, { ...session, familyId: session.familyId });
}

export function directMerchantCatalog(actorId: string, session?: MerchantSession) {
  if (!session?.familyId || session.actorId !== actorId || session.role !== "merchant") throw new DshPublicError(401,"UNAUTHENTICATED");
  const {identity,dsh}=directMerchantOrigins();
  const scope={...session,familyId:session.familyId};
  return { ...createBrowserMerchantCatalog(identity,dsh,scope), importRun:createBrowserMerchantCatalogImport(identity,dsh,scope) };
}

export function directMerchantEmployees(actorId:string,storeId:string,session?:MerchantSession){
  if(!session?.familyId||session.actorId!==actorId||session.role!=="merchant")throw new DshPublicError(401,"UNAUTHENTICATED");
  const {identity,dsh}=directMerchantOrigins();
  return createBrowserEmployees(identity,dsh,{...session,familyId:session.familyId},{kind:"merchant",storeId});
}

export async function readBrowserStoreProfile(storeId: string, actorId: string, signal: AbortSignal, session?: MerchantSession) {
  requireProfileScope(storeId, actorId);
  return (await directMerchantStoreProfile(actorId, session).read(storeId, signal)).value;
}

export async function readBrowserMerchantPublicLink(scope: MerchantPublicLinkTarget, signal: AbortSignal, session?: MerchantSession) {
  requireProfileScope(scope.storeId, scope.actorId);
  if (!session?.familyId || session.actorId !== scope.actorId || session.role !== "merchant") {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  const { identity, dsh } = directMerchantOrigins();
  if (!browserDshOriginAdmitted(dsh) || !createBrowserIdentitySession(identity, "merchant").configured()) {
    throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  }
  // Public and authenticated evidence must refer to the same browser owner.
  const owner = createBrowserMerchantStoreProfile(identity, dsh, { ...session, familyId: session.familyId });
  return verifyMerchantPublicLink({ ...scope, dshOrigin: dsh }, async (storeId, _actorId, lifetime) => (await owner.read(storeId, lifetime)).value, signal);
}

export async function readBrowserStanding(actorId: string, signal: AbortSignal, session?: MerchantSession) {
  if (!session?.familyId || session.actorId !== actorId || session.role !== "merchant") {
    throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
  }
  const { identity, dsh } = directMerchantOrigins();
  return (await readBrowserMerchantDSHStanding(identity, dsh, { ...session, familyId: session.familyId }, signal)).value;
}

export async function requestBrowserAdmissionCode(phone: string, signal: AbortSignal) {
  return directIdentity().requestCode(phone, signal);
}

export async function submitBrowserAdmissionCode(ticket: string, code: string, signal: AbortSignal): Promise<MerchantSession> {
  return directIdentity().verify(ticket, code, signal);
}

export async function signOutBrowserAdmission(signal: AbortSignal, expectedActorId: string | null, familyId?: string): Promise<void> {
  if (expectedActorId === null && familyId === undefined) return directIdentity().leave(signal, null);
  if (expectedActorId === null || familyId === undefined) throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
  return directIdentity().leave(signal, { actorId: expectedActorId, familyId });
}

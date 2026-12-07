import { captureJsonRecord } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";
import type { IdentityRole, IssuedRoleSession, VerifiedIdentitySession } from "./identity-evidence.ts";
import { constrainIdentitySessionLifetime, createIdentityExpiryClock, identitySessionClock, isIdentityActorId, isIdentityCredential, isIdentityFamilyId, issuedSessionFrom, sessionExpiryMilliseconds, validSessionExpiry } from "./identity-evidence.ts";
import { IdentityClientError } from "./owner-response.ts";
import { createNativeIdentitySettlement, isIdentitySessionDenied, readVerifiedIdentitySession } from "./sessions.ts";
import { ownerRequest } from "./transport.ts";

export type PersistentIdentityGrant = {
  familyId: string;
  refreshToken: string;
  refreshExpiresAt: string;
};
export type RotatedIdentitySession = IssuedRoleSession & PersistentIdentityGrant;
export type PersistedIdentityCredentials = Readonly<{accessToken:string;refreshToken:string;familyId:string;actorId:string;role:IdentityRole}>;

type CredentialHandoff = (
  credentials: PersistedIdentityCredentials, previousBearer: string, rotated: boolean,
) => Promise<boolean>;
type VerifiedRead = { session: VerifiedIdentitySession; bearer: string };
export type FamilyContext = Readonly<{ actorId: string; role: IdentityRole; familyId: string }>;

const unknownResult = () => new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
const staleView = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");

function receipt(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const result = captureJsonRecord(value, keys);
  if (!result) throw unknownResult();
  return result;
}

/** Preserve the original refresh grant observation until durable handoff.
 * Local expiry is not evidence of owner-side revocation. */
export function requireLivePersistentGrant(grant: PersistentIdentityGrant): void {
  let expiry: PropertyDescriptor | undefined;
  let family: PropertyDescriptor | undefined;
  try { expiry = Object.getOwnPropertyDescriptor(grant, "refreshExpiresAt"); } catch { /* invalid evidence */ }
  try { family = Object.getOwnPropertyDescriptor(grant, "familyId"); } catch { /* invalid evidence */ }
  if (!family || !Object.hasOwn(family, "value") || !isIdentityFamilyId(family.value) ||
      !expiry || !Object.hasOwn(expiry, "value") ||
      !validSessionExpiry(expiry.value, identitySessionClock(grant)())) throw unknownResult();
}

function grantFrom(value: unknown, admittedNow: () => number): PersistentIdentityGrant {
  const grant = receipt(value, ["familyId", "refreshToken", "refreshExpiresAt"]);
  if (!isIdentityFamilyId(grant.familyId) || !isIdentityCredential(grant.refreshToken) || typeof grant.refreshExpiresAt !== "string") throw unknownResult();
  const admitted = Object.freeze({ familyId: grant.familyId, refreshToken: grant.refreshToken, refreshExpiresAt: grant.refreshExpiresAt });
  identitySessionClock(admitted, admittedNow);
  requireLivePersistentGrant(admitted);
  return admitted;
}

export async function establishPersistentIdentitySession(
  baseUrl: string, accessToken: string, signal?: AbortSignal,
): Promise<PersistentIdentityGrant> {
  const now = createIdentityExpiryClock();
  return grantFrom(await ownerRequest(baseUrl, identityOperations.establishPersistentIdentitySession.path,
    accessToken, "POST", 201, signal), now);
}

export { isIdentityFamilyId };

/** Capture one detached family constraint from own data fields. No accessor
 * or inherited field can change the meaning between validation and encoding. */
type BrowserFamilyContext = Readonly<{ actorId: string; role: IdentityRole; familyId: string }>;
export function captureIdentityFamilyContext(expected: unknown, browserRole: IdentityRole): BrowserFamilyContext;
export function captureIdentityFamilyContext(expected: unknown): FamilyContext;
export function captureIdentityFamilyContext(expected: unknown, browserRole?: IdentityRole): FamilyContext {
  try {
    if (!expected || typeof expected !== "object" || Array.isArray(expected)) throw new Error();
    const actor = Object.getOwnPropertyDescriptor(expected, "actorId");
    const family = Object.getOwnPropertyDescriptor(expected, "familyId");
    const nativeRole = browserRole === undefined ? Object.getOwnPropertyDescriptor(expected, "role") : undefined;
    if (!actor || !Object.hasOwn(actor, "value") || !family || !Object.hasOwn(family, "value") ||
        (browserRole === undefined && (!nativeRole || !Object.hasOwn(nativeRole, "value")))) throw new Error();
    const actorId: unknown = actor.value;
    const familyId: unknown = family?.value;
    const role: unknown = browserRole ?? nativeRole?.value;
    if (!isIdentityActorId(actorId) ||
        (role !== "customer" && role !== "merchant" && role !== "captain" && role !== "operator") ||
        !isIdentityFamilyId(familyId)) throw new Error();
    return Object.freeze({ actorId, role, familyId });
  } catch {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
}

export function encodeFamilyContext(expected: FamilyContext): string {
  const { actorId, role, familyId } = captureIdentityFamilyContext(expected);
  return role + ":" + encodeURIComponent(actorId) + ":" + familyId;
}

export async function rotatePersistentIdentitySession(
  baseUrl: string, refreshToken: string, expected: FamilyContext, signal?: AbortSignal,
): Promise<RotatedIdentitySession> {
  const context = captureIdentityFamilyContext(expected);
  const now = createIdentityExpiryClock();
  const value = receipt(await ownerRequest(baseUrl, identityOperations.rotatePersistentIdentitySession.path,
    refreshToken, "POST", 200, signal, undefined, false, encodeFamilyContext(context)), ["familyId", "accessToken", "sessionExpiresAt", "refreshToken", "refreshExpiresAt"]);
  const admitted = Object.freeze({
    ...issuedSessionFrom({ accessToken: value.accessToken, sessionExpiresAt: value.sessionExpiresAt }, now),
    ...grantFrom({ familyId: value.familyId, refreshToken: value.refreshToken, refreshExpiresAt: value.refreshExpiresAt }, now),
  });
  if (admitted.familyId !== context.familyId) throw unknownResult();
  identitySessionClock(admitted, now);
  return admitted;
}

async function revokeFamily(
  origin: string, refreshToken: string, expected: FamilyContext, caller?: AbortSignal, cleanup = false,
): Promise<void> {
  const context = captureIdentityFamilyContext(expected);
  await ownerRequest(origin, identityOperations.revokePersistentIdentitySession.path,
    refreshToken, "DELETE", 204, caller, undefined, cleanup, encodeFamilyContext(context));
}

export async function revokePersistentIdentitySession(
  baseUrl: string, refreshToken: string, expected: FamilyContext, signal?: AbortSignal,
): Promise<void> {
  await revokeFamily(baseUrl, refreshToken, expected, signal);
}

// Local time and cancellation can invalidate a view, never establish an
// authoritative owner denial or revoke an acknowledged credential family.
function publishRead(session: VerifiedIdentitySession, bearer: string, signal: AbortSignal): VerifiedRead {
  if (signal.aborted || !validSessionExpiry(session.sessionExpiresAt, identitySessionClock(session)())) throw staleView();
  return { session, bearer };
}



// The owner receipt, verified principal and secure-storage acknowledgement
// are separate boundaries. Only an unacknowledged handoff is eligible for
// best-effort cleanup; publication after acknowledgement is view-local.
async function acknowledgeGrant(
  origin: string, received: PersistedIdentityCredentials, grant: PersistentIdentityGrant,
  previous: string, rotated: boolean, verify: () => Promise<VerifiedIdentitySession>,
  commit: CredentialHandoff, view: AbortSignal, issued: IssuedRoleSession | undefined, expected: FamilyContext,
): Promise<VerifiedIdentitySession> {
  let admitted: VerifiedIdentitySession;
  try {
    const session = await verify();
    if (!rotated && view.aborted) throw staleView();
    requireLivePersistentGrant(grant);
    if (!validSessionExpiry(session.sessionExpiresAt, identitySessionClock(session)())) throw staleView();
    admitted = issued ? constrainIdentitySessionLifetime(session, issued, "OPERATION_RESULT_UNKNOWN") : session;
    if (admitted.actorId !== expected.actorId || admitted.role !== expected.role || admitted.familyId !== expected.familyId ||
        grant.familyId !== expected.familyId || received.familyId !== expected.familyId) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    if (!await commit(received, previous, rotated)) throw staleView();
  } catch (error) {
    await revokeFamily(origin, grant.refreshToken, expected, undefined, true).catch(() => undefined);
    throw error;
  }
  // An acknowledged generation belongs to installed recovery, not mutation
  // compensation. Settle the exact received bearer at the original owner;
  // the storage owner separately confirms its installed snapshot.
  const requireGrant = async () => {
    try { requireLivePersistentGrant(grant); } catch { throw staleView(); }
  };
  const settlement = createNativeIdentitySettlement(admitted, view, identitySessionClock(admitted), requireGrant,
    () => readVerifiedIdentitySession(origin, received.accessToken, view));
  try {
    return (await settlement.confirm()).session;
  } catch (error) {
    // A late refusal cannot authorize retiring a possibly replaced family.
    if (isIdentitySessionDenied(error)) throw staleView();
    throw error;
  }
}

async function enrollCurrent(
  origin: string, current: VerifiedIdentitySession, bearer: string,
  signal: AbortSignal, commit: CredentialHandoff,
): Promise<VerifiedRead> {
  let grant: PersistentIdentityGrant;
  try {
    grant = await establishPersistentIdentitySession(origin, bearer, signal);
  } catch (error) {
    // Optional enrollment never retries an uncertain write or persists an
    // unreceived credential. A surviving access receipt remains independent.
    if (signal.aborted) throw staleView();
    if (!(error instanceof IdentityClientError && [0, 409, 503].includes(error.status))) throw error;
    return publishRead(current, bearer, signal);
  }
  const expected = { actorId: current.actorId, role: current.role, familyId: grant.familyId } as const;
  const session = await acknowledgeGrant(origin, { accessToken: bearer, refreshToken: grant.refreshToken,
    familyId: grant.familyId, actorId: current.actorId, role: current.role },
    grant, bearer, false, async () => readVerifiedIdentitySession(origin, bearer, signal), commit, signal, undefined, expected);
  return publishRead(session, bearer, signal);
}

async function rotateVerified(
  origin: string, bearer: string, refreshToken: string, context: FamilyContext,
  signal: AbortSignal, prepare: (context: FamilyContext) => Promise<void>, commit: CredentialHandoff,
): Promise<VerifiedRead> {
  // A verified actor and role constrain the owner mutation itself, not only
  // its receipt. Quarantine precedes dispatch; a lost rotation is not replayed.
  await prepare(context);
  const received = await rotatePersistentIdentitySession(origin, refreshToken, context);
  const session = await acknowledgeGrant(origin, { accessToken: received.accessToken, refreshToken: received.refreshToken,
    familyId: received.familyId, actorId: context.actorId, role: context.role }, received, bearer, true, async () => {
    const verified = await readVerifiedIdentitySession(origin, received.accessToken);
    if (verified.role !== context.role || verified.actorId !== context.actorId || verified.familyId !== context.familyId) {
      throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    }
    return verified;
  }, commit, signal, received, context);
  return publishRead(session, received.accessToken, signal);
}

// Identity owns actor, role and family. Installed-session renewal requires
// either the current verified actor or an independently retained expectation.
// Owner denial without that expectation authorizes no credential mutation.
export async function readPersistentIdentityRole(
  origin: string, bearer: string, refreshToken: string | null, role: IdentityRole,
  signal: AbortSignal, prepareRotation: (context: FamilyContext) => Promise<void>, commit: CredentialHandoff,
  expectedActorId?: string, expectedFamilyId?: string,
): Promise<VerifiedRead> {
  if ((expectedActorId !== undefined && !isIdentityActorId(expectedActorId)) ||
      (expectedFamilyId !== undefined && !isIdentityFamilyId(expectedFamilyId))) throw staleView();
  let current: VerifiedIdentitySession | null;
  try {
    current = await readVerifiedIdentitySession(origin, bearer, signal);
  } catch (error) {
    if (!(refreshToken && expectedActorId !== undefined && expectedFamilyId !== undefined && isIdentitySessionDenied(error))) throw error;
    current = null;
  }
  if (signal.aborted) throw staleView();
  if (current) {
    if (expectedActorId !== undefined && current.actorId !== expectedActorId) throw staleView();
    if (current.role !== role) throw new IdentityClientError(403, "FORBIDDEN");
    if (expectedFamilyId !== undefined && current.familyId !== expectedFamilyId) {
      throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    }
    if (!refreshToken && !current.familyId) return enrollCurrent(origin, current, bearer, signal, commit);
    if (!refreshToken || !current.familyId) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
    const expiry = sessionExpiryMilliseconds(current.sessionExpiresAt);
    // An old local binding needs one owner-verified rotation to establish
    // that both stored credentials name the same family.
    if (expectedFamilyId !== undefined && expiry !== null && expiry - identitySessionClock(current)() > 120_000) {
      return publishRead(current, bearer, signal);
    }
  }
  const actorId = expectedActorId ?? current?.actorId;
  if (!refreshToken || actorId === undefined) throw staleView();
  const familyId = expectedFamilyId ?? current?.familyId;
  if (familyId === undefined) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
  return rotateVerified(origin, bearer, refreshToken, { actorId, role, familyId }, signal, prepareRotation, commit);
}

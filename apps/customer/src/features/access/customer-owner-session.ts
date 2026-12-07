import { DshPublicError, settleDshOwnerRefusal } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, type createBrowserIdentitySession, createIdentityExpiryClock, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityPermissionDenied, isIdentitySessionContextLost, isIdentitySessionDenied, parseBrowserIdentitySession, parseVerifiedIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "./customer-native-session.ts";
import { type ConstrainExpiry, type OwnerOperationClock, runCustomerOwnerOperation } from "./owner-operation-lifetime.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: (VerifiedIdentitySession & { familyId?: string }) | null }>;
export type NativeOwnerDependencies = {
  origin: string | null;
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
};

export const ownerInvalid = () => new DshPublicError(400, "INVALID_REQUEST");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");
const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const uncertain = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

function requireLive(expiresAt: number | null, now: OwnerOperationClock): number {
  if (expiresAt === null || !Number.isFinite(expiresAt) || expiresAt <= now()) throw denied();
  return expiresAt;
}
function sessionExpiry(session: VerifiedIdentitySession): number {
  const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
  if (expiresAt === null) throw unavailable();
  return expiresAt;
}

// The DSH SDK alone authenticates a wire refusal; Identity settles the
// initiating context. Both success and refusal must survive this same
// operation lifetime before a consumer can observe either outcome.
type RejectSettled = (cause: unknown, expiresAt: number) => never;

async function run<T>(caller: AbortSignal, mutation: boolean,
  operation: (signal: AbortSignal, dispatch: (expiresAt: number) => void, now: OwnerOperationClock, constrain: ConstrainExpiry, rejectSettled: RejectSettled) => Promise<T>,
  expiryOf: (value: T) => number | null): Promise<T> {
  caller.throwIfAborted();
  let dispatched = false;
  let admittedRefusal: DshPublicError | undefined;
  return runCustomerOwnerOperation(caller, 15000, (signal, check, now, constrain) =>
    operation(signal, expiresAt => {
      check();
      requireLive(expiresAt, now);
      dispatched = true;
    }, now, constrain, (cause, expiresAt) => {
      check();
      if (mutation && !dispatched) throw unavailable();
      const refusal = settleDshOwnerRefusal(cause, expiresAt);
      if (!refusal || refusal.settledExpiresAt === undefined) throw unavailable();
      const bound = constrain(refusal.settledExpiresAt);
      admittedRefusal = settleDshOwnerRefusal(refusal, bound);
      if (!admittedRefusal) throw unavailable();
      throw admittedRefusal;
    }), (cause, interrupted, expired) => {
      if (!interrupted && !expired && admittedRefusal && cause === admittedRefusal) throw admittedRefusal;
      if (mutation && dispatched) throw uncertain();
      if (expired) throw denied();
      if (!interrupted && cause instanceof DshPublicError && cause.status === 401 && cause.code === "UNAUTHORIZED") throw cause;
      throw unavailable();
    }, value => expiryOf(value) ?? Number.NaN);
}

/** One native Customer admission projection; browser families cannot enter native commerce. */
export async function readNativeCustomerAdmission(admission: Admission, signal: AbortSignal, actor?: string, now = createIdentityExpiryClock()) {
  signal.throwIfAborted();
  const state = await admission(signal).catch(cause => {
    signal.throwIfAborted();
    if (isIdentitySessionDenied(cause) || isIdentityPermissionDenied(cause)) throw denied();
    throw unavailable();
  });
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  if (state.session === null) throw denied();
  let receipt: VerifiedIdentitySession;
  try { receipt = parseVerifiedIdentitySession(state.session, now); }
  catch {
    // Classify a rejected receipt without reading its getters or granting
    // authority. Identity's original parser alone admits successful evidence.
    const fields = captureJsonRecord(state.session, ["actorId", "role", "sessionExpiresAt"], ["familyId"]);
    if (fields && Object.hasOwn(fields, "familyId")) throw denied();
    const expiry = fields && identitySessionExpiryMilliseconds(fields.sessionExpiresAt);
    if (typeof expiry === "number" && expiry <= now()) throw denied();
    throw unavailable();
  }
  if (receipt.familyId !== undefined || receipt.role !== "customer" || (actor !== undefined && actor !== receipt.actorId)) throw denied();
  const session: Readonly<VerifiedIdentitySession & { role: "customer"; familyId?: never }> = receipt as Readonly<VerifiedIdentitySession & { role: "customer"; familyId?: never }>;
  return { session, expiresAt: requireLive(sessionExpiry(session), now) };
}
export function createNativeCustomerOwner(dependencies: NativeOwnerDependencies) {
  function verifySession(signal: AbortSignal, actor?: string) {
    return run(signal, false, async (lifetime, _dispatch, now, constrain) => {
      const before = await readNativeCustomerAdmission(dependencies.readAdmission, lifetime, actor, now);
      constrain(before.expiresAt, before.session);
      return before.session;
    }, sessionExpiry);
  }
  function execute<T extends { actorId: string }>(
    signal: AbortSignal, expected: string | undefined, mutation: boolean,
    operation: (owner: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>,
  ) {
    return run(signal, mutation, async (lifetime, dispatch, now, constrain, rejectSettled) => {
      const origin = dependencies.origin;
      if (origin === null) throw unavailable();
      const { session: before, expiresAt: initialExpiry } = await readNativeCustomerAdmission(dependencies.readAdmission, lifetime, expected, now);
      constrain(initialExpiry, before);
      const result = await dependencies.withRead(lifetime, bearer => {
        dispatch(initialExpiry);
        return operation(origin, bearer, before.actorId, lifetime);
      }, before.actorId);
      lifetime.throwIfAborted();
      if (result.kind !== "ready" && result.kind !== "settled-error") throw result.kind === "signed-out" ? denied() : unavailable();
      const expiresAt = requireLive(Math.min(initialExpiry, result.expiresAt), now);
      constrain(expiresAt);
      if (result.kind === "settled-error") return rejectSettled(result.error, expiresAt);
      if (result.value.actorId !== before.actorId) throw unavailable();
      return { value: result.value, expiresAt };
    }, receipt => receipt.expiresAt);
  }
  return { verifySession, execute };
}

type BrowserIdentity = Pick<ReturnType<typeof createBrowserIdentitySession>, "configured" | "observe" | "renew">;
type CustomerBrowserState =
  | Readonly<{ enabled: boolean; renewalRequired: boolean; session: null; expiresAt: null }>
  | Readonly<{ enabled: true; renewalRequired: boolean; session: BrowserIdentitySession; expiresAt: number }>;

/** Project the Identity SDK's session receipt once for all Customer browser
 * consumers. The caller chooses observe versus renew and owns its operation lifetime.
 */
export async function readCustomerBrowserState(
  identity: BrowserIdentity, signal: AbortSignal, actor?: string, familyId?: string, renew = false, now = createIdentityExpiryClock(),
): Promise<CustomerBrowserState> {
  signal.throwIfAborted();
  if ((actor === undefined) !== (familyId === undefined)) throw new IdentityClientError(401, "UNAUTHORIZED");
  if (!identity.configured()) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  const expected = actor === undefined || familyId === undefined ? undefined : Object.freeze({ actorId: actor, familyId });
  const state = renew ? await identity.renew(signal, expected) : await identity.observe(signal, expected);
  signal.throwIfAborted();
  const deniedState = { enabled: state.enabled, renewalRequired: state.renewalRequired, session: null, expiresAt: null } as const;
  if (!state.enabled || state.session === null) return deniedState;
  let session: BrowserIdentitySession;
  try { session = parseBrowserIdentitySession(state.session, now); }
  catch { return deniedState; }
  if (expected && (session.actorId !== expected.actorId || session.familyId !== expected.familyId)) {
    throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
  }
  const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
  if (session.role !== "customer" || expiresAt === null || expiresAt <= now()) return deniedState;
  return { enabled: true, renewalRequired: state.renewalRequired, session, expiresAt };
}

/** One strict operational admission. Guest presentation may observe a pending
 * session, but no owner operation can consume it before renewal. */
export async function requireCustomerBrowserState(
  identity: BrowserIdentity, signal: AbortSignal, actor?: string, familyId?: string, renew = false, now = createIdentityExpiryClock(),
): Promise<{ session: BrowserIdentitySession; expiresAt: number }> {
  const state = await readCustomerBrowserState(identity, signal, actor, familyId, renew, now);
  signal.throwIfAborted();
  if (!state.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  if (!state.session || state.renewalRequired || state.expiresAt <= now()) throw new IdentityClientError(401, "UNAUTHORIZED");
  return { session: state.session, expiresAt: state.expiresAt };
}

// One foreground visit owns one browser family, even if a replacement family belongs to the same actor.
export function createDirectCustomerOwner(identity: ReturnType<typeof createBrowserIdentitySession>) {
  let family: Pick<BrowserIdentitySession, "actorId" | "familyId"> | undefined;
  async function admit(signal: AbortSignal, actor: string | undefined, renew: boolean, now: OwnerOperationClock) {
    signal.throwIfAborted();
    if (actor !== undefined && (!family || actor !== family.actorId)) throw denied();
    let session: BrowserIdentitySession;
    try {
      ({ session } = await requireCustomerBrowserState(identity, signal, family?.actorId, family?.familyId, renew, now));
    } catch (cause) {
      if (isIdentitySessionContextLost(cause)) throw denied();
      throw cause;
    }
    signal.throwIfAborted();
    if (family && (session.actorId !== family.actorId || session.familyId !== family.familyId)) throw denied();
    requireLive(sessionExpiry(session), now);
    family ??= Object.freeze({ actorId: session.actorId, familyId: session.familyId });
    return session;
  }
  function verifySession(signal: AbortSignal, actor: string) {
    return run(signal, false, async (lifetime, _dispatch, now, constrain) => {
      const session = await admit(lifetime, actor, false, now);
      constrain(sessionExpiry(session), session);
      return session;
    }, sessionExpiry);
  }
  function execute<T extends { actorId: string }>(signal: AbortSignal, actor: string | undefined, mutation: boolean,
    operation: (session: BrowserIdentitySession, lifetime: AbortSignal, dispatch: () => void) => Promise<{ value: T; expiresAt: number }>) {
    if (mutation && actor === undefined) return Promise.reject(ownerInvalid());
    return run(signal, mutation, async (lifetime, dispatch, now, constrain, rejectSettled) => {
      const session = await admit(lifetime, actor, true, now);
      const initial = requireLive(sessionExpiry(session), now);
      constrain(initial, session);
      let result: { value: T; expiresAt: number };
      try {
        result = await operation(session, lifetime, () => dispatch(initial));
      } catch (cause) {
        // The browser SDK must already have settled the initiating family.
        // A raw wire refusal or a locally constructed error is not evidence.
        if (cause instanceof DshPublicError && cause.settledExpiresAt !== undefined) {
          return rejectSettled(cause, Math.min(initial, cause.settledExpiresAt));
        }
        throw cause;
      }
      lifetime.throwIfAborted();
      if (result.value.actorId !== session.actorId) throw unavailable();
      return { value: result.value, expiresAt: constrain(result.expiresAt) };
    }, receipt => receipt.expiresAt);
  }
  return { verifySession, execute };
}

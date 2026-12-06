import { DshPublicError, isolatedNativeDshOrigin } from "@bthwani/dsh";
import { type BrowserIdentitySession, type createBrowserIdentitySession, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityPermissionDenied, isIdentitySessionContextLost, isIdentitySessionDenied, type VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "./customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: (VerifiedIdentitySession & { familyId?: string }) | null }>;
export type NativeOwnerDependencies = {
  configuration: () => {
    platform: string; isDevice: boolean | null | undefined; development: boolean;
    identityOrigin: string | undefined; dshOrigin: string | undefined;
  };
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
};

export const ownerInvalid = () => new DshPublicError(400, "INVALID_REQUEST");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");
const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const uncertain = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

function requireLive(expiresAt: number | null): number {
  if (expiresAt === null || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw denied();
  return expiresAt;
}
function sessionExpiry(session: VerifiedIdentitySession): number {
  const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
  if (expiresAt === null) throw unavailable();
  return expiresAt;
}

// Shared bounded operation lifetime; a dispatched command cannot be reported as a definitive failure on interruption.
async function run<T>(caller: AbortSignal, mutation: boolean,
  operation: (signal: AbortSignal, dispatch: (expiresAt: number) => void) => Promise<T>,
  expiryOf: (value: T) => number | null): Promise<T> {
  caller.throwIfAborted();
  const deadline = new AbortController();
  const cutoff = performance.now() + 15000;
  const signal = AbortSignal.any([caller, deadline.signal]);
  const check = () => {
    if (performance.now() >= cutoff) deadline.abort();
    signal.throwIfAborted();
  };
  let dispatched = false;
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? uncertain() : unavailable());
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), 15000);
  try {
    const value = await Promise.race([operation(signal, expiresAt => {
      check();
      requireLive(expiresAt);
      dispatched = mutation;
    }), stopped]);
    check();
    requireLive(expiryOf(value));
    return value;
  } catch (cause) {
    if (dispatched) throw uncertain();
    if (performance.now() >= cutoff) deadline.abort();
    if (signal.aborted) throw unavailable();
    if (cause instanceof DshPublicError && cause.status === 401 && cause.code === "UNAUTHORIZED") throw cause;
    throw unavailable();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}

/** One native Customer admission projection; browser families cannot enter native commerce. */
export async function readNativeCustomerAdmission(admission: Admission, signal: AbortSignal, actor?: string) {
  signal.throwIfAborted();
  const state = await admission(signal).catch(cause => {
    signal.throwIfAborted();
    if (isIdentitySessionDenied(cause) || isIdentityPermissionDenied(cause)) throw denied();
    throw unavailable();
  });
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  if (state.session?.role !== "customer" || state.session.familyId !== undefined || (actor !== undefined && actor !== state.session.actorId)) throw denied();
  if (!isIdentityActorId(state.session.actorId)) throw unavailable();
  const session: Readonly<VerifiedIdentitySession & { role: "customer"; familyId?: never }> = Object.freeze({ actorId: state.session.actorId, role: state.session.role,
    sessionExpiresAt: state.session.sessionExpiresAt });
  const expiresAt = requireLive(sessionExpiry(session));
  return { session, expiresAt };
}
export function createNativeCustomerOwner(dependencies: NativeOwnerDependencies) {
  function verifySession(signal: AbortSignal, actor?: string) {
    return run(signal, false, async lifetime => (await readNativeCustomerAdmission(dependencies.readAdmission, lifetime, actor)).session, sessionExpiry);
  }
  function execute<T extends { actorId: string }>(
    signal: AbortSignal, expected: string | undefined, mutation: boolean,
    operation: (owner: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>,
  ) {
    return run(signal, mutation, async (lifetime, dispatch) => {
      const { platform, isDevice, identityOrigin, dshOrigin, development } = dependencies.configuration();
      const origin = isolatedNativeDshOrigin(platform, isDevice, identityOrigin, dshOrigin, development);
      if (origin === null) throw unavailable();
      const { session: before, expiresAt: initialExpiry } = await readNativeCustomerAdmission(dependencies.readAdmission, lifetime, expected);
      const result = await dependencies.withRead(lifetime, bearer => {
        dispatch(initialExpiry);
        return operation(origin, bearer, before.actorId, lifetime).catch(() => { throw unavailable(); });
      }, before.actorId);
      lifetime.throwIfAborted();
      if (result.kind !== "ready") throw result.kind === "signed-out" ? denied() : unavailable();
      const expiresAt = requireLive(Math.min(initialExpiry, result.expiresAt));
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
  identity: BrowserIdentity, signal: AbortSignal, actor?: string, familyId?: string, renew = false,
): Promise<CustomerBrowserState> {
  signal.throwIfAborted();
  if ((actor === undefined) !== (familyId === undefined)) throw new IdentityClientError(401, "UNAUTHORIZED");
  if (!identity.configured()) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  const expected = actor === undefined || familyId === undefined ? undefined : Object.freeze({ actorId: actor, familyId });
  const state = renew ? await identity.renew(signal, expected) : await identity.observe(signal, expected);
  signal.throwIfAborted();
  const session = state.session;
  if (session && expected && (session.actorId !== expected.actorId || session.familyId !== expected.familyId)) {
    throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
  }
  const expiresAt = session && identitySessionExpiryMilliseconds(session.sessionExpiresAt);
  if (!state.enabled || session?.role !== "customer" || !isIdentityActorId(session.actorId) ||
      expiresAt === null || expiresAt <= Date.now()) {
    return { enabled: state.enabled, renewalRequired: state.renewalRequired, session: null, expiresAt: null };
  }
  return { enabled: true, renewalRequired: state.renewalRequired, session, expiresAt };
}

// One foreground visit owns one browser family, even if a replacement family belongs to the same actor.
export function createDirectCustomerOwner(identity: ReturnType<typeof createBrowserIdentitySession>) {
  let family: Pick<BrowserIdentitySession, "actorId" | "familyId"> | undefined;
  async function admit(signal: AbortSignal, actor: string | undefined, renew: boolean) {
    signal.throwIfAborted();
    if (actor !== undefined && (!family || actor !== family.actorId)) throw denied();
    let state: CustomerBrowserState;
    try {
      state = await readCustomerBrowserState(identity, signal, family?.actorId, family?.familyId, renew);
    } catch (cause) {
      if (isIdentitySessionContextLost(cause)) throw denied();
      throw cause;
    }
    signal.throwIfAborted();
    if (!state.enabled) throw unavailable();
    const session = state.session;
    if (!session || state.renewalRequired ||
        (family && (session.actorId !== family.actorId || session.familyId !== family.familyId))) throw denied();
    requireLive(sessionExpiry(session));
    family ??= Object.freeze({ actorId: session.actorId, familyId: session.familyId });
    return session;
  }
  function verifySession(signal: AbortSignal, actor: string) {
    return run(signal, false, lifetime => admit(lifetime, actor, false), sessionExpiry);
  }
  function execute<T extends { actorId: string }>(signal: AbortSignal, actor: string | undefined, mutation: boolean,
    operation: (session: BrowserIdentitySession, lifetime: AbortSignal, dispatch: () => void) => Promise<{ value: T; expiresAt: number }>) {
    if (mutation && actor === undefined) return Promise.reject(ownerInvalid());
    return run(signal, mutation, async (lifetime, dispatch) => {
      const session = await admit(lifetime, actor, true);
      const initial = requireLive(sessionExpiry(session));
      const result = await operation(session, lifetime, () => dispatch(initial));
      lifetime.throwIfAborted();
      if (result.value.actorId !== session.actorId) throw unavailable();
      return { value: result.value, expiresAt: Math.min(initial, result.expiresAt) };
    }, receipt => receipt.expiresAt);
  }
  return { verifySession, execute };
}

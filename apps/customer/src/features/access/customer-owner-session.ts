import { DshPublicError, isolatedNativeDshOrigin } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { type BrowserIdentitySession, type createBrowserIdentitySession, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, type VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "./customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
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

// One monotonic operation budget covers verification, exchange and readback.
// The owner's absolute session expiry also bounds dispatch and final delivery.
// An interrupted dispatched command is not a definitive rejection.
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

async function verify(admission: Admission, signal: AbortSignal, actor?: string) {
  signal.throwIfAborted();
  const state = await admission(signal).catch(cause => {
    signal.throwIfAborted();
    if (cause instanceof IdentityClientError &&
      ((cause.status === 401 && cause.code === "UNAUTHORIZED") ||
        (cause.status === 403 && cause.code === "FORBIDDEN"))) throw denied();
    throw unavailable();
  });
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  if (state.session?.role !== "customer" || (actor !== undefined && actor !== state.session.actorId)) throw denied();
  if (!isIdentityActorId(state.session.actorId)) throw unavailable();
  const session = Object.freeze({ actorId: state.session.actorId, role: state.session.role,
    sessionExpiresAt: state.session.sessionExpiresAt });
  requireLive(sessionExpiry(session));
  return session;
}
export function createNativeCustomerOwner(dependencies: NativeOwnerDependencies) {
  function verifySession(signal: AbortSignal, actor?: string) {
    return run(signal, false, lifetime => verify(dependencies.readAdmission, lifetime, actor), sessionExpiry);
  }
  function execute<T extends { actorId: string }>(
    signal: AbortSignal, expected: string | undefined, mutation: boolean,
    operation: (owner: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>,
  ) {
    return run(signal, mutation, async (lifetime, dispatch) => {
      const { platform, isDevice, identityOrigin, dshOrigin, development } = dependencies.configuration();
      const origin = isolatedNativeDshOrigin(platform, isDevice, identityOrigin, dshOrigin, development);
      if (origin === null) throw unavailable();
      const before = await verify(dependencies.readAdmission, lifetime, expected);
      const initialExpiry = requireLive(sessionExpiry(before));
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

// The route is selected by the feature's static local contract, never by user
// input. No cross-origin credentials, arbitrary forwarding, or browser bearer.
export function createWebCustomerOwner(admission: Admission, path: string, maxBytes: number) {
  if (!/^\/api\/customer-auth\/[a-z-]+$/.test(path)) throw ownerInvalid();
  function verifySession(signal: AbortSignal, actor?: string) {
    return run(signal, false, lifetime => verify(admission, lifetime, actor), sessionExpiry);
  }
  function execute<T extends { actorId: string }>(
    signal: AbortSignal, actor: string | undefined, query: URLSearchParams, method: "GET" | "PUT" | "POST",
    parse: (value: unknown, current: string) => T,
  ) {
    const target = `${path}?${query.toString()}`;
    return run(signal, method !== "GET", async (lifetime, dispatch) => {
      const before = await verify(admission, lifetime, actor);
      const initialExpiry = requireLive(sessionExpiry(before));
      dispatch(initialExpiry);
      let value: T | undefined;
      try {
        const reply = await fetch(target, {
          method, credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
          headers: { "X-Customer-Context": encodeURIComponent(before.actorId) },
        });
        try {
          lifetime.throwIfAborted();
          if (reply.status === 200 && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
            const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes, timeoutMs: 2000 });
            lifetime.throwIfAborted();
            value = parse(body, before.actorId);
          }
        } finally { discardResponse(reply); }
      } catch { lifetime.throwIfAborted(); }
      const current = await verify(admission, lifetime, before.actorId);
      const expiresAt = requireLive(Math.min(initialExpiry, sessionExpiry(current)));
      lifetime.throwIfAborted();
      if (!value || value.actorId !== current.actorId) throw unavailable();
      return { value, expiresAt };
    }, receipt => receipt.expiresAt);
  }
  return { verifySession, execute };
}

// A single foreground visit owns one browser family. Never perform an
// unbound renewal for a follow-up or write, including same-actor replacement.
export function createDirectCustomerOwner(identity: ReturnType<typeof createBrowserIdentitySession>) {
  let family: Pick<BrowserIdentitySession, "actorId" | "familyId"> | undefined;
  async function admit(signal: AbortSignal, actor: string | undefined, renew: boolean) {
    signal.throwIfAborted();
    if (!identity.configured()) throw unavailable();
    if (actor !== undefined && (!family || actor !== family.actorId)) throw denied();
    let state: Awaited<ReturnType<typeof identity.observe>>;
    try {
      state = renew ? await identity.renew(signal, family) : await identity.observe(signal, family);
    } catch (cause) {
      if (cause instanceof IdentityClientError &&
          (cause.code === "SESSION_CONTEXT_CHANGED" || (cause.status === 401 && cause.code === "UNAUTHORIZED"))) throw denied();
      throw cause;
    }
    signal.throwIfAborted();
    if (!state.enabled) throw unavailable();
    const session = state.session;
    if (!session || session.role !== "customer" || state.renewalRequired ||
        (family && (session.actorId !== family.actorId || session.familyId !== family.familyId))) throw denied();
    requireLive(sessionExpiry(session));
    family ??= Object.freeze({ actorId: session.actorId, familyId: session.familyId });
    return session;
  }
  function verifySession(signal: AbortSignal, actor: string) {
    return run(signal, false, lifetime => admit(lifetime, actor, false), sessionExpiry);
  }
  function acquireSession(signal: AbortSignal, actor?: string) {
    return run(signal, false, lifetime => admit(lifetime, actor, true), sessionExpiry);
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
  return { verifySession, acquireSession, execute };
}

import { DshPublicError } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, type VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "./customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
export type NativeOwnerDependencies = {
  configuration: () => {
    platform: string; isDevice: boolean | null | undefined;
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
function isolatedOrigin(config: ReturnType<NativeOwnerDependencies["configuration"]>): string {
  const { platform, isDevice, identityOrigin: identity, dshOrigin: dsh } = config;
  if (platform !== "android" || isDevice !== false || !identity || !dsh ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(dsh)) throw unavailable();
  try {
    const i = new URL(identity), d = new URL(dsh);
    if (i.origin === identity && d.origin === dsh && i.port !== d.port) return dsh;
  } catch { /* Reject malformed configuration. */ }
  throw unavailable();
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
      const origin = isolatedOrigin(dependencies.configuration());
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

import { DshPublicError, isIsolatedDshOrigin } from "@bthwani/dsh";
import {
  confirmIdentityRevocation, establishPersistentIdentitySession, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential, isIdentitySessionDenied, isolatedIdentityStorageOrigin, issueCustomerPhoneChallenge,
  readPersistentIdentityRole, readVerifiedIdentitySession, revokePersistentIdentitySession,
  revokeVerifiedIdentitySession, type VerifiedIdentitySession, verifyMerchantAdmission,
} from "@bthwani/identity";

type Store = Readonly<{
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}>;
type Binding = Readonly<{ origin: string; actorId: string }>;
const accessKey = "bthwani.merchant.synthetic-admission.v1";
const refreshKey = accessKey + ".refresh.v1";
const pendingKey = accessKey + ".pending.v1";
const bindingKey = accessKey + ".binding.v1";
const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
const signOutRequired = () => new IdentityClientError(409, "SIGN_OUT_REQUIRED");
const unverifiedBinding = () => new IdentityClientError(409, "SESSION_BINDING_UNVERIFIED");
type Pending = "issuing" | "refreshing" | "sign-out" | "owner-denied";

// Device storage owns only credential handoff. Identity owns every verification,
// role admission, expiry, rotation and revocation; DSH owns Store grants.
export function createMerchantNativeSession(store: Store, rawOrigin: string | undefined, rawDsh: string | undefined) {
  const identity = isolatedIdentityStorageOrigin(rawOrigin, "http");
  const dsh = isIsolatedDshOrigin(rawDsh, "local") ? rawDsh : null;
  let tail: Promise<void> = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  function owner() {
    if (!identity) throw unavailable();
    return identity;
  }
  async function snapshot() {
    const [access, refresh, pending, raw] = await Promise.all([
      store.get(accessKey), store.get(refreshKey), store.get(pendingKey), store.get(bindingKey),
    ]);
    let binding: Binding | null = null;
    if (raw !== null) {
      try {
        const value = JSON.parse(raw) as Partial<Binding> | null;
        if (value && Object.keys(value).length === 2 && value.origin === identity &&
          isIdentityActorId(value.actorId)) {
          binding = { origin: value.origin, actorId: value.actorId };
        }
      } catch { /* Preserve unknown stored state; never send it to another owner. */ }
    }
    // Legacy/unbound or malformed credentials require authorized recovery,
    // not automatic migration, deletion, or transmission to a new owner.
    if ((access !== null || refresh !== null) && (!binding ||
      (access !== null && !isIdentityCredential(access)) || (refresh !== null && !isIdentityCredential(refresh)))) {
      throw unverifiedBinding();
    }
    if (raw !== null && !binding) throw unverifiedBinding();
    if (pending !== null && !["issuing", "in-flight", "refreshing", "sign-out", "owner-denied"].includes(pending)) throw unverifiedBinding();
    return { access, refresh, pending, binding };
  }
  async function mark(marker: Pending) {
    await store.put(pendingKey, marker).catch(() => undefined);
    if (await store.get(pendingKey) !== marker) throw unknown();
  }
  async function removeConfirmed(key: string) {
    await store.remove(key).catch(() => undefined);
    if (await store.get(key) !== null) throw unknown();
  }
  async function clear() {
    // Keep recovery authority until both credentials are confirmed absent.
    await removeConfirmed(refreshKey);
    await removeConfirmed(accessKey);
    await removeConfirmed(bindingKey);
    await removeConfirmed(pendingKey);
  }
  function sameCredentials(before: Awaited<ReturnType<typeof snapshot>>, after: Awaited<ReturnType<typeof snapshot>>) {
    return before.access === after.access && before.refresh === after.refresh &&
      before.binding?.actorId === after.binding?.actorId && before.binding?.origin === after.binding?.origin;
  }
  async function recover(signal: AbortSignal, logout?: Awaited<ReturnType<typeof snapshot>>) {
    const saved = await snapshot();
    if (logout && (saved.pending !== "sign-out" || !sameCredentials(logout, saved))) throw stale();
    if (!saved.pending) return;
    signal.throwIfAborted();
    const { access, refresh, binding } = saved;
    if (access) {
      try {
        const verified = await readVerifiedIdentitySession(owner(), access, signal);
        if (verified.role !== "merchant" || verified.actorId !== binding?.actorId) throw stale();
      } catch (error) {
        if (!isIdentitySessionDenied(error)) throw error;
      }
    }
    // The installed binding only narrows the owner operation. Never use
    // unbound refresh revocation to recover an installed Merchant family.
    let familyEnded = false;
    if (refresh && binding) {
      try {
        await revokePersistentIdentitySession(owner(), refresh, signal, { actorId: binding.actorId, role: "merchant" });
        familyEnded = true;
      } catch (error) {
        if (error instanceof IdentityClientError && error.code === "SESSION_CONTEXT_CHANGED") {
          throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
        }
        if (!isIdentitySessionDenied(error)) throw error;
      }
    }
    if (!familyEnded && access) await confirmIdentityRevocation(() => revokeVerifiedIdentitySession(owner(), access, signal));
    signal.throwIfAborted();
    const after = await snapshot();
    if (saved.pending !== after.pending || !sameCredentials(saved, after)) throw stale();
    await clear();
  }
  async function release(access: string, refresh: string, actor: string, marker: Pending) {
    const saved = await snapshot();
    if (saved.pending !== marker || saved.access !== access || saved.refresh !== refresh ||
        saved.binding?.actorId !== actor) throw unknown();
    await removeConfirmed(pendingKey);
  }
  async function readCurrent(signal: AbortSignal) {
    signal.throwIfAborted();
    await recover(signal);
    const saved = await snapshot();
    if (!saved.access && !saved.refresh) return null;
    if (!saved.access || !saved.refresh || !saved.binding) throw signOutRequired();
    const actor = saved.binding.actorId;
    try {
      const current = await readPersistentIdentityRole(owner(), saved.access, saved.refresh, "merchant", signal,
        async () => {
          signal.throwIfAborted();
          const before = await snapshot();
          if (before.pending || before.access !== saved.access || before.refresh !== saved.refresh ||
              before.binding?.actorId !== actor) throw stale();
          await mark("refreshing");
        },
        async (issued, previous, rotated) => {
          const now = await snapshot();
          if (now.access !== previous || now.refresh !== saved.refresh || now.binding?.actorId !== actor ||
            (rotated ? now.pending !== "refreshing" : Boolean(now.pending) || signal.aborted)) return false;
          // A refresh token can never switch the device's bound actor.
          const verified = await readVerifiedIdentitySession(owner(), issued.accessToken);
          if (verified.role !== "merchant" || verified.actorId !== actor) return false;
          await store.put(refreshKey, issued.refreshToken);
          if (rotated) {
            await store.put(accessKey, issued.accessToken);
            await release(issued.accessToken, issued.refreshToken, actor, "refreshing");
          }
          return true;
        }, actor);
      signal.throwIfAborted();
      const after = await snapshot();
      if (current.session.role !== "merchant" || current.session.actorId !== actor || after.pending ||
        after.access !== current.bearer || after.binding?.actorId !== actor) throw stale();
      return current;
    } catch (error) {
      if (!isIdentitySessionDenied(error) || signal.aborted) throw error;
      await mark("owner-denied");
      await recover(signal);
      return null;
    }
  }
  async function read(signal: AbortSignal) {
    if (!identity) return { enabled: false, session: null };
    return serial(async () => ({ enabled: true, session: (await readCurrent(signal))?.session ?? null }));
  }
  async function requestCode(phone: string, signal: AbortSignal) {
    return serial(async () => {
      owner();
      await recover(signal);
      const saved = await snapshot();
      if (saved.access || saved.refresh) throw signOutRequired();
      signal.throwIfAborted();
      return issueCustomerPhoneChallenge(owner(), phone, signal);
    });
  }
  async function verify(ticket: string, code: string, signal: AbortSignal): Promise<VerifiedIdentitySession> {
    return serial(async () => {
      owner();
      await recover(signal);
      const saved = await snapshot();
      if (saved.access || saved.refresh) throw signOutRequired();
      signal.throwIfAborted();
      await mark("issuing");
      let bearer: string | undefined;
      let refresh: string | undefined;
      let binding: Binding | undefined;
      try {
        const issued = await verifyMerchantAdmission(owner(), ticket, code, signal);
        bearer = issued.bearer;
        binding = { origin: owner(), actorId: issued.session.actorId };
        const grant = await establishPersistentIdentitySession(owner(), bearer, signal);
        refresh = grant.refreshToken;
        signal.throwIfAborted();
        await store.put(bindingKey, JSON.stringify(binding));
        await store.put(accessKey, bearer);
        await store.put(refreshKey, refresh);
        signal.throwIfAborted();
        if (Date.parse(issued.session.sessionExpiresAt) <= Date.now()) throw unknown();
        await release(bearer, refresh, binding.actorId, "issuing");
        signal.throwIfAborted();
        return issued.session;
      } catch (error) {
        // An issued family is not released from quarantine without confirmed
        // revocation or exact acknowledged handoff. No automatic OTP retry.
        const a = bearer;
        const r = refresh;
        let confirmed = true;
        try {
          if (r) await confirmIdentityRevocation(() => revokePersistentIdentitySession(owner(), r, AbortSignal.timeout(2000)));
          if (a) await confirmIdentityRevocation(() => revokeVerifiedIdentitySession(owner(), a, AbortSignal.timeout(2000)));
        } catch { confirmed = false; }
        if (confirmed && a) await clear();
        else if (binding && a) {
          await mark("issuing");
          await store.put(bindingKey, JSON.stringify(binding));
          await store.put(accessKey, a);
          if (r) await store.put(refreshKey, r);
        }
        throw error;
      }
    });
  }
  async function signOut(signal: AbortSignal, expectedActorId: string | null) {
    return serial(async () => {
      owner();
      const changed = () => new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
      if (expectedActorId !== null && !isIdentityActorId(expectedActorId)) throw changed();
      signal.throwIfAborted();
      const saved = await snapshot();
      if (!saved.access && !saved.refresh && !saved.pending && !saved.binding) return;
      if (expectedActorId !== null && (!saved.access || saved.binding?.actorId !== expectedActorId)) throw changed();
      if (saved.access) {
        try {
          const verified = await readVerifiedIdentitySession(owner(), saved.access, signal);
          if (verified.role !== "merchant" || verified.actorId !== saved.binding?.actorId ||
              expectedActorId === null || verified.actorId !== expectedActorId) throw changed();
        } catch (error) {
          if (expectedActorId !== null || !isIdentitySessionDenied(error)) throw error;
        }
      }
      const before = await snapshot();
      if (!sameCredentials(saved, before) || saved.pending !== before.pending) throw changed();
      signal.throwIfAborted();
      await mark("sign-out");
      await recover(signal, before);
    });
  }
  async function withSession<T>(
    signal: AbortSignal, run: (bearer: string, origin: string) => Promise<T>, actorId: string, writing = false,
  ): Promise<T> {
    if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    if (!identity || !dsh || new URL(dsh).port === new URL(identity).port) throw unavailable();
    const before = await serial(() => readCurrent(signal));
    if (!before) throw new IdentityClientError(401, "UNAUTHORIZED");
    if (before.session.actorId !== actorId) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    const initialExpiry = identitySessionExpiryMilliseconds(before.session.sessionExpiresAt);
    signal.throwIfAborted();
    if (initialExpiry === null || initialExpiry <= Date.now()) throw stale();

    // Both success and refusal belong to the authority that started this
    // operation. Only the owner may verify it; a later receipt cannot extend it.
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await run(before.bearer, dsh) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    try {
      const expiresAt = await serial(async () => {
        signal.throwIfAborted();
        const saved = await snapshot();
        if (saved.pending || saved.access !== before.bearer || saved.binding?.actorId !== actorId) throw stale();
        const verified = await readVerifiedIdentitySession(owner(), before.bearer, signal);
        const latestExpiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
        if (verified.role !== "merchant" || verified.actorId !== actorId || latestExpiry === null) throw stale();
        const installed = await snapshot();
        if (installed.pending || !sameCredentials(saved, installed)) throw stale();
        signal.throwIfAborted();
        return Math.min(initialExpiry, latestExpiry);
      });
      signal.throwIfAborted();
      if (expiresAt <= Date.now()) throw stale();
    } catch {
      throw new DshPublicError(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
  return { read, requestCode, verify, signOut, withSession };
}

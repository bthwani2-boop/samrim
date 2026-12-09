import type { VerifiedIdentitySession } from "./identity-evidence.ts";
import { constrainIdentitySessionLifetime, createIdentityExpiryClock, identitySessionClock, isIdentityActorId, isIdentityCredential } from "./identity-evidence.ts";
import { isolatedIdentityStorageOrigin } from "./isolated-session-storage.ts";
import { createNativeCredentialStorage, formatNativeIdentityBinding, type NativeCredentialSnapshot, type NativeIdentityBinding, type NativeIdentityStore, parseNativeIdentityBinding, sameNativeCredentialSnapshot } from "./native-credential-storage.ts";
import { IdentityClientError } from "./owner-response.ts";
import { establishPersistentIdentitySession, type readPersistentIdentityRole, requireLivePersistentGrant, revokePersistentIdentitySession } from "./persistent-sessions.ts";
import { issueCustomerPhoneChallenge, verifyCustomerPhoneChallenge } from "./phone-challenge.ts";
import { verifyMerchantAdmission } from "./role-admission.ts";
import { confirmIdentityRevocation, createNativeIdentitySettlement, isIdentitySessionDenied, readVerifiedIdentitySession, revokeVerifiedIdentitySession } from "./sessions.ts";

export { parseNativeIdentityBinding };

type Binding = NativeIdentityBinding;

type Current = Awaited<ReturnType<typeof readPersistentIdentityRole>>;
const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
const signOutRequired = () => new IdentityClientError(409, "SIGN_OUT_REQUIRED");
const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");

export function nativeSessionPresentation(session: VerifiedIdentitySession): VerifiedIdentitySession {
  const { actorId, role, sessionExpiresAt } = session;
  const view = Object.freeze({ actorId, role, sessionExpiresAt });
  identitySessionClock(view, identitySessionClock(session));
  return view;
}

// One native Identity sequencing primitive. Each credential namespace owns
// its own instance; callers keep independent storage and observation lanes.
// A failed operation rejects its caller without poisoning subsequent work.
export function createNativeIdentityQueue() {
  let tail: Promise<void> = Promise.resolve();
  return Object.freeze({
    run<T>(operation: () => Promise<T>): Promise<T> {
      const result = tail.then(operation);
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
    idle: () => tail,
  });
}

// Device credential handoff is app-owned; session verification and rotation are Identity-owned.
export function createNativeIdentitySession(store: NativeIdentityStore, rawOrigin: string | null | undefined, role: "customer" | "merchant") {
  const configuredOrigin = isolatedIdentityStorageOrigin(rawOrigin, role === "merchant" ? "http" : "http-or-https");
  const credentials = createNativeCredentialStorage(store, role);
  const changed = () => new IdentityClientError(409, role === "customer" ? "CUSTOMER_CONTEXT_CHANGED" : "MERCHANT_CONTEXT_CHANGED");
  const unverified = () => role === "customer" ? unavailable() : new IdentityClientError(409, "SESSION_BINDING_UNVERIFIED");
  const expiryNow = createIdentityExpiryClock();
  const { run: serial } = createNativeIdentityQueue();
  function owner(): string {
    if (!configuredOrigin) throw unavailable();
    return configuredOrigin;
  }
  function project(stored: NativeCredentialSnapshot) {
    const { bearer: access, refresh, marker: pending, binding: raw } = stored;
    const binding = raw === null ? null : parseNativeIdentityBinding(raw, configuredOrigin);
    // Preserve unrecognized stored state; never send it to another owner.
    if (raw !== null && !binding) throw unverified();
    if ((access !== null || refresh !== null) && (!binding ||
      (access !== null && !isIdentityCredential(access)) || (refresh !== null && !isIdentityCredential(refresh)))) {
      throw unverified();
    }
    if (pending !== null && !["issuing", "refreshing", "sign-out", "owner-denied", ...(role === "merchant" ? ["in-flight"] : [])].includes(pending)) {
      throw role === "merchant" ? unverified() : signOutRequired();
    }
    return { access, refresh, pending, binding, stored };
  }
  async function snapshot() { return project(await credentials.read()); }
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  // A receipt is a local capability for precisely the installed credential pair, not a reusable actor assertion.
  const admitted = new WeakMap<Current, Snapshot>();
  function sameSnapshot(before: Snapshot, after: Snapshot) {
    return sameNativeCredentialSnapshot(before.stored, after.stored);
  }
  async function requireSnapshot(expected: Snapshot, signal?: AbortSignal): Promise<Snapshot> {
    const observed = await snapshot();
    if (!sameSnapshot(expected, observed)) throw stale();
    signal?.throwIfAborted();
    return observed;
  }
  async function recover(signal: AbortSignal, expected?: Snapshot) {
    const saved = expected ? await requireSnapshot(expected, signal) : await snapshot();
    if (!saved.pending && ((!saved.access && !saved.refresh && !saved.binding) || (saved.access && saved.refresh))) return;
    if (!await credentials.recover(owner(), saved.stored, saved.binding?.actorId ?? null, signal)) throw unverified();
  }
  async function readCurrent(signal: AbortSignal): Promise<Current | null> {
    signal.throwIfAborted();
    await recover(signal);
    const saved = await snapshot();
    if (!saved.access && !saved.refresh) return null;
    if (!saved.access || !saved.binding || !saved.refresh) throw signOutRequired();
    const result = await credentials.renew(owner(), saved.stored, saved.binding.actorId, signal, expiryNow);
    if (result.kind === "denied") {
      await recover(signal, project(result.snapshot));
      return null;
    }
    const final = project(result.snapshot);
    const receipt = Object.freeze({ session: result.session, bearer: result.bearer });
    admitted.set(receipt, final);
    return receipt;
  }

  async function read(signal: AbortSignal) {
    if (!configuredOrigin) return { enabled: false, session: null };
    return serial(async () => {
      const current = await readCurrent(signal);
      return { enabled: true, session: current ? nativeSessionPresentation(current.session) : null };
    });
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
      let expected = await credentials.change(saved.stored, "marker", "issuing");
      let bearer: string | undefined;
      let refresh: string | undefined;
      let binding: Binding | undefined;
      let acknowledged = false;
      try {
        let verified: VerifiedIdentitySession;
        if (role === "merchant") {
          const issued = await verifyMerchantAdmission(owner(), ticket, code, signal);
          bearer = issued.bearer;
          verified = issued.session;
        } else {
          const issued = await verifyCustomerPhoneChallenge(owner(), ticket, code, signal);
          bearer = issued.accessToken;
          verified = constrainIdentitySessionLifetime(await readVerifiedIdentitySession(owner(), bearer, signal), issued);
        }
        if (verified.role !== role) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        const installedBearer = bearer;
        const grant = await establishPersistentIdentitySession(owner(), installedBearer, signal);
        refresh = grant.refreshToken;
        binding = { origin: owner(), actorId: verified.actorId, familyId: grant.familyId };
        requireLivePersistentGrant(grant);
        signal.throwIfAborted();
        const publicationFailure = () => role === "merchant" ? unknown() : stale();
        const receipt = Object.freeze({ ...verified, familyId: grant.familyId });
        // The settlement owns the original receipt, local generation and
        // owner observation. Credential issuance and storage acknowledgement
        // alone cannot prove current authority after an asynchronous effect.
        const settlement = createNativeIdentitySettlement(receipt, signal, expiryNow,
          async () => {
            if (!sameNativeCredentialSnapshot(expected, await credentials.read())) throw stale();
          },
          () => readVerifiedIdentitySession(owner(), installedBearer, signal));
        const encodedBinding = formatNativeIdentityBinding(owner(), verified.actorId, grant.familyId);
        if (!encodedBinding) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        expected = await credentials.change(expected, "binding", encodedBinding);
        expected = await credentials.change(expected, "bearer", installedBearer);
        expected = await credentials.change(expected, "refresh", refresh);
        signal.throwIfAborted();
        requireLivePersistentGrant(grant);
        try { await settlement.requireCurrent(); }
        catch { signal.throwIfAborted(); throw publicationFailure(); }
        requireLivePersistentGrant(grant);
        expected = await credentials.release(expected);
        acknowledged = true;
        requireLivePersistentGrant(grant);
        signal.throwIfAborted();
        let confirmed: Awaited<ReturnType<typeof settlement.confirm>>;
        try { confirmed = await settlement.confirm(); }
        catch (cause) {
          // The OTP was consumed and the local generation is acknowledged.
          // Do not translate a new owner denial into a bad phone proof, nor
          // compensate the installed family on a failed final observation.
          signal.throwIfAborted();
          if (isIdentitySessionDenied(cause) || (cause instanceof IdentityClientError && cause.code === "OWNER_RESPONSE_STALE")) {
            throw publicationFailure();
          }
          throw unknown();
        }
        requireLivePersistentGrant(grant);
        signal.throwIfAborted();
        if (confirmed.expiresAt <= identitySessionClock(confirmed.session)()) throw publicationFailure();
        return nativeSessionPresentation(confirmed.session);
      } catch (cause) {
        if (acknowledged) throw cause;
        // Preserve quarantine and any received family when cleanup is uncertain.
        // Never retry an OTP automatically.
        const receivedAccess = bearer;
        const receivedRefresh = refresh;
        let confirmed = true;
        try {
          if (receivedRefresh) {
            const receivedBinding = binding;
            if (!receivedBinding?.familyId) throw unknown();
            const context = { actorId: receivedBinding.actorId, role, familyId: receivedBinding.familyId };
            await confirmIdentityRevocation(() => revokePersistentIdentitySession(owner(), receivedRefresh,
              context, AbortSignal.timeout(2000)));
          }
          if (receivedAccess) await confirmIdentityRevocation(() => revokeVerifiedIdentitySession(owner(), receivedAccess, AbortSignal.timeout(2000)));
        } catch { confirmed = false; }
        // Never compensate local state that no longer belongs to this
        // issuance, including a replacement installed while cleanup ran.
        if (sameNativeCredentialSnapshot(expected, await credentials.read()) && receivedAccess) {
          if (!expected.marker) expected = await credentials.change(expected, "marker", "issuing");
          if (confirmed) await credentials.clear(expected);
          else if (binding) {
            const encodedBinding = binding.familyId
              ? formatNativeIdentityBinding(binding.origin, binding.actorId, binding.familyId)
              : JSON.stringify(binding);
            if (encodedBinding) expected = await credentials.change(expected, "binding", encodedBinding);
            expected = await credentials.change(expected, "bearer", receivedAccess);
            if (receivedRefresh) expected = await credentials.change(expected, "refresh", receivedRefresh);
          }
        }
        throw cause;
      }
    });
  }
  async function signOut(signal: AbortSignal, expectedActorId: string | null) {
    return serial(async () => {
      owner();
      if (expectedActorId === null ? role !== "merchant" : !isIdentityActorId(expectedActorId)) throw changed();
      signal.throwIfAborted();
      const saved = await snapshot();
      if (!saved.access && !saved.refresh && !saved.pending && !saved.binding) return;
      if (expectedActorId !== null && (saved.binding?.actorId !== expectedActorId ||
        (role === "merchant" ? !saved.access : !saved.access && !saved.refresh))) throw changed();
      if (saved.access) {
        try {
          const verified = await readVerifiedIdentitySession(owner(), saved.access, signal);
          if (verified.role !== role || verified.actorId !== saved.binding?.actorId ||
            (saved.binding.familyId !== undefined && verified.familyId !== saved.binding.familyId) ||
            expectedActorId === null || verified.actorId !== expectedActorId) throw changed();
        } catch (cause) {
          if (!isIdentitySessionDenied(cause) ||
            (role === "merchant" ? expectedActorId !== null : !saved.refresh)) throw cause;
        }
      }
      const before = await snapshot();
      if (!sameSnapshot(saved, before)) throw changed();
      signal.throwIfAborted();
      await recover(signal, project(await credentials.change(before.stored, "marker", "sign-out")));
    });
  }

  // Identity owns the complete lifetime of an installed credential's use.
  // Domain owners retain their operation and error semantics; no application
  // independently admits or settles the initiating credential pair.
  async function executeOwner<T>(signal: AbortSignal, operation: (bearer: string, actorId: string) => Promise<T>,
    expectedActorId?: string): Promise<
      | { kind: "unavailable" }
      | { kind: "signed-out" }
      | { kind: "context-changed" }
      | { kind: "settlement-denied" }
      | { kind: "settlement-failed"; error: unknown }
      | { kind: "settled"; actorId: string; expiresAt: number; outcome: { ok: true; value: T } | { ok: false; error: unknown } }
    > {
    if (!configuredOrigin || (expectedActorId !== undefined && !isIdentityActorId(expectedActorId))) return { kind: "unavailable" };
    const before = await serial(() => readCurrent(signal));
    if (!before) return { kind: "signed-out" };
    const actorId = before.session.actorId;
    if (expectedActorId !== undefined && actorId !== expectedActorId) return { kind: "context-changed" };
    const original = admitted.get(before);
    if (!original) throw stale();
    const settlement = createNativeIdentitySettlement(before.session, signal, expiryNow,
      () => requireSnapshot(original, signal),
      () => readVerifiedIdentitySession(owner(), before.bearer, signal));
    await serial(settlement.requireCurrent);
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await operation(before.bearer, actorId) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    try {
      const confirmed = await serial(async () => {
        const saved = await snapshot();
        if (saved.binding?.actorId !== actorId || (!saved.access && !saved.refresh)) return null;
        try {
          return await settlement.confirm();
        } catch (error) {
          if (isIdentitySessionDenied(error)) return null;
          throw error;
        }
      });
      signal.throwIfAborted();
      if (confirmed === null) return { kind: "settlement-denied" };
      if (confirmed.expiresAt <= expiryNow()) throw stale();
      return { kind: "settled", actorId, expiresAt: confirmed.expiresAt, outcome };
    } catch (error) {
      return { kind: "settlement-failed", error };
    }
  }

  return { read, requestCode, verify, signOut, executeOwner };
}

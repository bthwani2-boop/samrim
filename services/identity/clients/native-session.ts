import { parseJSONDocument } from "@bthwani/http-json";
import { isolatedIdentityStorageOrigin } from "./isolated-session-storage.ts";
import { establishPersistentIdentitySession, readPersistentIdentityRole, revokePersistentIdentitySession } from "./persistent-sessions.ts";
import { issueCustomerPhoneChallenge, verifyCustomerPhoneChallenge } from "./phone-challenge.ts";
import { verifyMerchantAdmission } from "./role-admission.ts";
import { confirmIdentityRevocation, isIdentitySessionContextChanged, isIdentitySessionDenied, readVerifiedIdentitySession, revokeVerifiedIdentitySession } from "./sessions.ts";
import { createIdentityExpiryClock, exactKeys, IdentityClientError, sessionExpiryMilliseconds as identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential } from "./transport.ts";
import type { VerifiedIdentitySession } from "./types.ts";

export type NativeIdentityStore = Readonly<{
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}>;
type Binding = Readonly<{ origin: string; actorId: string }>;

// Stored bindings are untrusted representations of the original owner context.
// Validate the document before projecting it; JSON.parse alone loses duplicate keys.
export function parseNativeIdentityBinding(raw: string, origin: string | null | undefined): Binding | null {
  try {
    const document = parseJSONDocument(raw, "integer");
    if (document === null || typeof document !== "object" || Array.isArray(document)) return null;
    const value = document as Record<string, unknown>;
    if (!exactKeys(value, ["origin", "actorId"]) || typeof value.origin !== "string" ||
        value.origin !== origin || !isIdentityActorId(value.actorId)) return null;
    return { origin: value.origin, actorId: value.actorId };
  } catch {
    return null;
  }
}

// One observation-only settlement foundation for every installed native role.
// The app supplies its exact installed-snapshot check and the original owner
// observation. Neither the peer result nor a local clock can renew authority.
export function createNativeIdentitySettlement(
  receipt: VerifiedIdentitySession,
  signal: AbortSignal,
  now: () => number,
  requireInstalled: () => Promise<unknown>,
  verify: () => Promise<VerifiedIdentitySession>,
) {
  const initial = Object.freeze({ ...receipt });
  const firstExpiry = identitySessionExpiryMilliseconds(initial.sessionExpiresAt);
  function requireLifetime(expiresAt: number | null): number {
    if (signal.aborted || expiresAt === null || expiresAt <= now()) throw stale();
    return expiresAt;
  }
  async function requireCurrent() {
    requireLifetime(firstExpiry);
    await requireInstalled();
    requireLifetime(firstExpiry);
  }
  async function confirm() {
    await requireCurrent();
    let latest: VerifiedIdentitySession;
    try {
      latest = Object.freeze({ ...await verify() });
    } catch (error) {
      // An exact owner refusal must still belong to the initiating snapshot.
      if (isIdentitySessionDenied(error)) await requireCurrent();
      throw error;
    }
    const latestExpiry = identitySessionExpiryMilliseconds(latest.sessionExpiresAt);
    if (latest.role !== initial.role || latest.actorId !== initial.actorId ||
        latestExpiry === null || firstExpiry === null) throw stale();
    const expiresAt = Math.min(firstExpiry, latestExpiry);
    requireLifetime(expiresAt);
    await requireInstalled();
    requireLifetime(expiresAt);
    return { session: latestExpiry < firstExpiry ? latest : initial, expiresAt };
  }
  return { requireCurrent, confirm };
}

type Current = Awaited<ReturnType<typeof readPersistentIdentityRole>>;
const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
const signOutRequired = () => new IdentityClientError(409, "SIGN_OUT_REQUIRED");
const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");

// Device credential handoff is app-owned; session verification and rotation are Identity-owned.
export function createNativeIdentitySession(store: NativeIdentityStore, rawOrigin: string | null | undefined, role: "customer" | "merchant") {
  const configuredOrigin = isolatedIdentityStorageOrigin(rawOrigin, role === "merchant" ? "http" : "http-or-https");
  const accessKey = role === "customer" ? "bthwani.customer.synthetic-identity.v1" : "bthwani.merchant.synthetic-admission.v1";
  const refreshKey = accessKey + ".refresh.v1";
  const pendingKey = accessKey + ".pending.v1";
  const bindingKey = accessKey + ".binding.v1";
  const changed = () => new IdentityClientError(409, role === "customer" ? "CUSTOMER_CONTEXT_CHANGED" : "MERCHANT_CONTEXT_CHANGED");
  const unverified = () => role === "customer" ? unavailable() : new IdentityClientError(409, "SESSION_BINDING_UNVERIFIED");
  const expiryNow = createIdentityExpiryClock();
  let tail: Promise<void> = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  function owner(): string {
    if (!configuredOrigin) throw unavailable();
    return configuredOrigin;
  }
  async function snapshot() {
    const [access, refresh, pending, raw] = await Promise.all([
      store.get(accessKey), store.get(refreshKey), store.get(pendingKey), store.get(bindingKey),
    ]);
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
    return { access, refresh, pending, binding };
  }
  async function mark(marker: "issuing" | "refreshing" | "sign-out" | "owner-denied") {
    await store.put(pendingKey, marker).catch(() => undefined);
    if (await store.get(pendingKey) !== marker) throw unknown();
  }
  async function removeConfirmed(key: string) {
    await store.remove(key).catch(() => undefined);
    if (await store.get(key) !== null) throw unknown();
  }
  async function clear() {
    // Keep the owner binding and recovery marker until credentials are gone.
    await removeConfirmed(refreshKey);
    await removeConfirmed(accessKey);
    await removeConfirmed(bindingKey);
    await removeConfirmed(pendingKey);
  }
  async function release(access: string, refresh: string, actor: string, marker: "issuing" | "refreshing") {
    const saved = await snapshot();
    if (saved.pending !== marker || saved.access !== access || saved.refresh !== refresh ||
        saved.binding?.actorId !== actor) throw unknown();
    await removeConfirmed(pendingKey);
  }
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  // A receipt is a local capability for precisely the installed credential pair, not a reusable actor assertion.
  const admitted = new WeakMap<Current, Snapshot>();
  function sameSnapshot(before: Snapshot, after: Snapshot) {
    return before.pending === after.pending && before.access === after.access &&
      before.refresh === after.refresh && before.binding?.actorId === after.binding?.actorId &&
      before.binding?.origin === after.binding?.origin;
  }
  async function requireSnapshot(expected: Snapshot, signal?: AbortSignal): Promise<Snapshot> {
    const observed = await snapshot();
    if (!sameSnapshot(expected, observed)) throw stale();
    signal?.throwIfAborted();
    return observed;
  }
  async function recover(signal: AbortSignal, expected?: Snapshot) {
    const saved = expected ? await requireSnapshot(expected, signal) : await snapshot();
    if (!saved.pending) return;
    signal.throwIfAborted();
    const { access, refresh, binding } = saved;
    let active = false;
    if (access) {
      try {
        const verified = await readVerifiedIdentitySession(owner(), access, signal);
        if (verified.role !== role || verified.actorId !== binding?.actorId) throw stale();
        active = true;
      } catch (error) {
        if (!isIdentitySessionDenied(error)) throw error;
      }
    }
    // Every installed recovery marker uses the same scoped retirement.
    // Only newly received, uninstalled receipts use unbound compensation.
    await requireSnapshot(saved, signal);
    let familyEnded = false;
    if (refresh && binding) {
      try {
        await revokePersistentIdentitySession(owner(), refresh, signal, { actorId: binding.actorId, role });
        familyEnded = true;
      } catch (cause) {
        if (isIdentitySessionContextChanged(cause)) {
          throw changed();
        }
        if (!isIdentitySessionDenied(cause)) throw cause;
      }
    }
    if (!familyEnded && active && access) {
      await requireSnapshot(saved, signal);
      await confirmIdentityRevocation(() => revokeVerifiedIdentitySession(owner(), access, signal));
    }
    await requireSnapshot(saved, signal);
    await clear();
  }
  async function readCurrent(signal: AbortSignal): Promise<Current | null> {
    signal.throwIfAborted();
    await recover(signal);
    const saved = await snapshot();
    if (!saved.access && !saved.refresh) return null;
    if (!saved.access || !saved.binding || !saved.refresh) throw signOutRequired();
    const actor = saved.binding.actorId;
    // Follow the exact installed snapshot throughout the owner operation.
    // An old denial or handoff never acquires authority over a successor.
    let expected = saved;
    try {
      const result = await readPersistentIdentityRole(owner(), saved.access, saved.refresh, role, signal,
        async () => {
          signal.throwIfAborted();
          await requireSnapshot(expected, signal);
          await mark("refreshing");
          expected = { ...expected, pending: "refreshing" };
          await requireSnapshot(expected);
        },
        async (issued, previous, rotated) => {
          const now = await snapshot();
          if (!sameSnapshot(expected, now) || now.access !== previous ||
            (rotated ? now.pending !== "refreshing" : Boolean(now.pending) || signal.aborted)) return false;
          // Rotation after access expiry must not change the device's bound actor.
          const verified = await readVerifiedIdentitySession(owner(), issued.accessToken);
          if (verified.role !== role || verified.actorId !== actor) return false;
          await requireSnapshot(expected);
          await store.put(refreshKey, issued.refreshToken);
          if (rotated) {
            await store.put(accessKey, issued.accessToken);
            await release(issued.accessToken, issued.refreshToken, actor, "refreshing");
          }
          expected = { ...expected, refresh: issued.refreshToken,
            access: rotated ? issued.accessToken : expected.access, pending: null };
          await requireSnapshot(expected);
          return true;
        }, actor);
      signal.throwIfAborted();
      const final = await requireSnapshot(expected, signal);
      const expiresAt = identitySessionExpiryMilliseconds(result.session.sessionExpiresAt);
      if (expiresAt === null || expiresAt <= expiryNow() ||
        result.session.role !== role || result.session.actorId !== actor ||
        final.pending || final.access !== result.bearer || final.binding?.actorId !== actor) throw stale();
      const receipt = Object.freeze({ session: Object.freeze({ ...result.session }), bearer: result.bearer });
      admitted.set(receipt, final);
      return receipt;
    } catch (cause) {
      if (!isIdentitySessionDenied(cause) || signal.aborted) throw cause;
      await requireSnapshot(expected, signal);
      await mark("owner-denied");
      await recover(signal, { ...expected, pending: "owner-denied" });
      return null;
    }
  }

  async function read(signal: AbortSignal) {
    if (!configuredOrigin) return { enabled: false, session: null };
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
        let verified: VerifiedIdentitySession;
        if (role === "merchant") {
          const issued = await verifyMerchantAdmission(owner(), ticket, code, signal);
          bearer = issued.bearer;
          verified = issued.session;
        } else {
          const issued = await verifyCustomerPhoneChallenge(owner(), ticket, code, signal);
          bearer = issued.accessToken;
          verified = await readVerifiedIdentitySession(owner(), bearer, signal);
        }
        if (verified.role !== role) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        binding = { origin: owner(), actorId: verified.actorId };
        const grant = await establishPersistentIdentitySession(owner(), bearer, signal);
        refresh = grant.refreshToken;
        signal.throwIfAborted();
        await store.put(bindingKey, JSON.stringify(binding));
        await store.put(accessKey, bearer);
        await store.put(refreshKey, refresh);
        signal.throwIfAborted();
        const expiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
        if (expiry === null || expiry <= expiryNow()) throw role === "merchant" ? unknown() : stale();
        await release(bearer, refresh, verified.actorId, "issuing");
        signal.throwIfAborted();
        return verified;
      } catch (cause) {
        // Preserve quarantine and any received family when cleanup is uncertain.
        // Never retry an OTP automatically.
        const receivedAccess = bearer;
        const receivedRefresh = refresh;
        let confirmed = true;
        try {
          if (receivedRefresh) await confirmIdentityRevocation(() => revokePersistentIdentitySession(owner(), receivedRefresh, AbortSignal.timeout(2000)));
          if (receivedAccess) await confirmIdentityRevocation(() => revokeVerifiedIdentitySession(owner(), receivedAccess, AbortSignal.timeout(2000)));
        } catch { confirmed = false; }
        if (confirmed && receivedAccess) await clear();
        else if (binding && receivedAccess) {
          await mark("issuing");
          await store.put(bindingKey, JSON.stringify(binding));
          await store.put(accessKey, receivedAccess);
          if (receivedRefresh) await store.put(refreshKey, receivedRefresh);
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
            expectedActorId === null || verified.actorId !== expectedActorId) throw changed();
        } catch (cause) {
          if (!isIdentitySessionDenied(cause) ||
            (role === "merchant" ? expectedActorId !== null : !saved.refresh)) throw cause;
        }
      }
      const before = await snapshot();
      if (!sameSnapshot(saved, before)) throw changed();
      signal.throwIfAborted();
      await mark("sign-out");
      await recover(signal, { ...before, pending: "sign-out" });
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

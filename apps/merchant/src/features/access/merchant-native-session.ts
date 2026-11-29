import { DshPublicError } from "@bthwani/dsh";
import {
  establishPersistentIdentitySession, IdentityClientError, issueCustomerPhoneChallenge,
  readPersistentIdentityRole, readVerifiedIdentitySession, revokePersistentIdentitySession,
  revokeVerifiedIdentitySession, type VerifiedIdentitySession,
} from "@bthwani/identity";
import { confirmRevocation, revoked, verifyMerchantAdmission } from "./admission.ts";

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
const opaque = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

export function isolatedMerchantNativeOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "10.0.2.2"].includes(url.hostname) &&
      url.port && raw === url.origin ? raw : null;
  } catch { return null; }
}

// Device storage owns only credential handoff. Identity owns every verification,
// role admission, expiry, rotation and revocation; DSH owns Store grants.
export function createMerchantNativeSession(store: Store, rawOrigin: string | undefined, rawDsh: string | undefined) {
  const identity = isolatedMerchantNativeOrigin(rawOrigin);
  const dsh = isolatedMerchantNativeOrigin(rawDsh);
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
          typeof value.actorId === "string" && value.actorId.length > 0) {
          binding = { origin: value.origin, actorId: value.actorId };
        }
      } catch { /* Preserve unknown stored state; never send it to another owner. */ }
    }
    // Legacy/unbound or malformed credentials require authorized recovery,
    // not automatic migration, deletion, or transmission to a new owner.
    if ((access !== null || refresh !== null) && (!binding ||
      (access !== null && !opaque.test(access)) || (refresh !== null && !opaque.test(refresh)))) {
      throw signOutRequired();
    }
    if (raw !== null && !binding) throw signOutRequired();
    if (pending !== null && !["issuing", "in-flight", "refreshing", "sign-out", "owner-denied"].includes(pending)) throw signOutRequired();
    return { access, refresh, pending, binding };
  }
  async function clear() {
    await store.remove(refreshKey);
    await store.remove(accessKey);
    await store.remove(bindingKey);
    await store.remove(pendingKey);
  }
  async function recover(signal: AbortSignal) {
    const saved = await snapshot();
    if (!saved.pending) return;
    signal.throwIfAborted();
    const { access, refresh } = saved;
    if (refresh) await confirmRevocation(() => revokePersistentIdentitySession(owner(), refresh, signal));
    if (access) await confirmRevocation(() => revokeVerifiedIdentitySession(owner(), access, signal));
    signal.throwIfAborted();
    await clear();
  }
  async function release(access: string, refresh: string, marker: string) {
    const saved = await snapshot();
    if (saved.pending !== marker || saved.access !== access || saved.refresh !== refresh) throw unknown();
    await store.remove(pendingKey).catch(() => undefined);
    if (await store.get(pendingKey) !== null) throw unknown();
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
          if (before.pending || before.access !== saved.access || before.binding?.actorId !== actor) throw stale();
          await store.put(pendingKey, "refreshing");
        },
        async (issued, previous, rotated) => {
          const now = await snapshot();
          if (now.access !== previous || now.binding?.actorId !== actor ||
            (rotated ? now.pending !== "refreshing" : Boolean(now.pending) || signal.aborted)) return false;
          // A refresh token can never switch the device's bound actor.
          const verified = await readVerifiedIdentitySession(owner(), issued.accessToken);
          if (verified.role !== "merchant" || verified.actorId !== actor) return false;
          await store.put(refreshKey, issued.refreshToken);
          if (rotated) {
            await store.put(accessKey, issued.accessToken);
            await release(issued.accessToken, issued.refreshToken, "refreshing");
          }
          return true;
        });
      signal.throwIfAborted();
      const after = await snapshot();
      if (current.session.role !== "merchant" || current.session.actorId !== actor || after.pending ||
        after.access !== current.bearer || after.binding?.actorId !== actor) throw stale();
      return current;
    } catch (error) {
      if (!revoked(error) || signal.aborted) throw error;
      await store.put(pendingKey, "owner-denied");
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
      await store.put(pendingKey, "issuing");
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
        await release(bearer, refresh, "issuing");
        return issued.session;
      } catch (error) {
        // An issued family is not released from quarantine without confirmed
        // revocation or exact acknowledged handoff. No automatic OTP retry.
        const a = bearer;
        const r = refresh;
        let confirmed = true;
        try {
          if (r) await confirmRevocation(() => revokePersistentIdentitySession(owner(), r, AbortSignal.timeout(2000)));
          if (a) await confirmRevocation(() => revokeVerifiedIdentitySession(owner(), a, AbortSignal.timeout(2000)));
        } catch { confirmed = false; }
        if (confirmed && a) await clear();
        else if (binding && a) {
          await store.put(pendingKey, "issuing");
          await store.put(bindingKey, JSON.stringify(binding));
          await store.put(accessKey, a);
          if (r) await store.put(refreshKey, r);
        }
        throw error;
      }
    });
  }
  async function signOut(signal: AbortSignal) {
    return serial(async () => {
      owner();
      const saved = await snapshot();
      if (saved.access || saved.refresh || saved.pending) {
        await store.put(pendingKey, "sign-out");
        await recover(signal);
      }
    });
  }
  async function withSession<T>(
    signal: AbortSignal, run: (bearer: string, origin: string) => Promise<T>, actorId: string, writing = false,
  ): Promise<T> {
    if (typeof actorId !== "string" || !actorId.trim()) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    if (!identity || !dsh || new URL(dsh).port === new URL(identity).port) throw unavailable();
    const before = await serial(() => readCurrent(signal));
    if (!before) throw new IdentityClientError(401, "UNAUTHORIZED");
    if (before.session.actorId !== actorId) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    signal.throwIfAborted();
    const result = await run(before.bearer, dsh);
    try {
      await serial(async () => {
        signal.throwIfAborted();
        const saved = await snapshot();
        if (saved.pending || saved.access !== before.bearer || saved.binding?.actorId !== before.session.actorId) throw stale();
        const verified = await readVerifiedIdentitySession(owner(), before.bearer, signal);
        if (verified.role !== "merchant" || verified.actorId !== before.session.actorId) throw stale();
        signal.throwIfAborted();
      });
    } catch {
      throw new DshPublicError(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
    }
    return result;
  }
  return { read, requestCode, verify, signOut, withSession };
}

import { DshPublicError, isIsolatedDshOrigin } from "@bthwani/dsh";
import { createNativeIdentitySession, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, isolatedIdentityStorageOrigin, type NativeIdentityStore } from "@bthwani/identity";

export function createMerchantNativeSession(store: NativeIdentityStore, rawOrigin: string | undefined, rawDsh: string | undefined) {
  const identity = isolatedIdentityStorageOrigin(rawOrigin, "http");
  const dsh = isIsolatedDshOrigin(rawDsh, "local") ? rawDsh : null;
  const native = createNativeIdentitySession(store, rawOrigin, "merchant");
  const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
  const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
  async function withSession<T>(
    signal: AbortSignal, run: (bearer: string, origin: string) => Promise<T>, actorId: string, writing = false,
  ): Promise<T> {
    if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    if (!identity || !dsh || new URL(dsh).port === new URL(identity).port) throw unavailable();
    const before = await native.current(signal);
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
      const expiresAt = await native.confirmCurrent(before, signal);
      signal.throwIfAborted();
      if (expiresAt <= Date.now()) throw stale();
    } catch {
      throw new DshPublicError(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
  return { read: native.read, requestCode: native.requestCode, verify: native.verify, signOut: native.signOut, withSession };
}

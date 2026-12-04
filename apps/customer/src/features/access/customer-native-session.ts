import { createNativeIdentitySession, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, isolatedIdentityStorageOrigin, type NativeIdentityStore } from "@bthwani/identity";

export function createCustomerNativeSession(store: NativeIdentityStore, rawOrigin: string | null) {
  const configuredOrigin = isolatedIdentityStorageOrigin(rawOrigin);
  const native = createNativeIdentitySession(store, rawOrigin, "customer");
  const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
  async function withRead<T extends { actorId: string }>(
    signal: AbortSignal, readOwner: (bearer: string, actorId: string) => Promise<T>, expectedActorId?: string,
  ): Promise<{ kind: "ready"; value: T; expiresAt: number } | { kind: "signed-out" | "unavailable" }> {
    if (!configuredOrigin || (expectedActorId !== undefined && !isIdentityActorId(expectedActorId))) {
      return { kind: "unavailable" };
    }
    const before = await native.current(signal);
    if (!before || (expectedActorId !== undefined && before.session.actorId !== expectedActorId)) {
      return { kind: "signed-out" };
    }
    signal.throwIfAborted();
    const initialExpiry = identitySessionExpiryMilliseconds(before.session.sessionExpiresAt);
    if (initialExpiry === null || initialExpiry <= Date.now()) throw stale();
    // Preserve the owner error (including an unconfirmed mutation) until the
    // native Identity boundary has independently reverified the session.
    let outcome: { kind: "value"; value: T } | { kind: "error"; error: unknown };
    try {
      outcome = { kind: "value", value: await readOwner(before.bearer, before.session.actorId) };
    } catch (error) {
      outcome = { kind: "error", error };
    }
    signal.throwIfAborted();
    const after = await native.current(signal);
    signal.throwIfAborted();
    if (!after || after.session.actorId !== before.session.actorId) return { kind: "signed-out" };
    const latestExpiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
    if (latestExpiry === null) return { kind: "unavailable" };
    const expiresAt = Math.min(initialExpiry, latestExpiry);
    if (after.bearer !== before.bearer || !(expiresAt > Date.now())) return { kind: "unavailable" };
    if (outcome.kind === "error") throw outcome.error;
    if (outcome.value.actorId !== before.session.actorId) return { kind: "unavailable" };
    return { kind: "ready", value: outcome.value, expiresAt };
  }
  return { read: native.read, requestCode: native.requestCode, verify: native.verify, signOut: native.signOut, withRead };
}

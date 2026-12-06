import { createNativeIdentitySession, IdentityClientError, isIdentityActorId, isolatedIdentityStorageOrigin, type NativeIdentityStore } from "@bthwani/identity";

export function createCustomerNativeSession(store: NativeIdentityStore, rawOrigin: string | null) {
  const configuredOrigin = isolatedIdentityStorageOrigin(rawOrigin);
  const native = createNativeIdentitySession(store, rawOrigin, "customer");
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
    // Preserve the owner error (including an unconfirmed mutation) until the
    // native Identity boundary has independently reverified the session.
    let outcome: { kind: "value"; value: T } | { kind: "error"; error: unknown };
    try {
      outcome = { kind: "value", value: await readOwner(before.bearer, before.session.actorId) };
    } catch (error) {
      outcome = { kind: "error", error };
    }
    signal.throwIfAborted();
    let expiresAt: number | null;
    try {
      expiresAt = await native.confirmCurrent(before, signal);
    } catch (error) {
      if (error instanceof IdentityClientError && error.code === "OWNER_RESPONSE_STALE") return { kind: "unavailable" };
      throw error;
    }
    signal.throwIfAborted();
    if (expiresAt === null) return { kind: "signed-out" };
    if (outcome.kind === "error") throw outcome.error;
    if (outcome.value.actorId !== before.session.actorId) return { kind: "unavailable" };
    return { kind: "ready", value: outcome.value, expiresAt };
  }
  return { read: native.read, requestCode: native.requestCode, verify: native.verify, signOut: native.signOut, withRead };
}

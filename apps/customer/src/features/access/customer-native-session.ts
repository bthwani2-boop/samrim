import { createNativeIdentitySession, IdentityClientError, type NativeIdentityStore } from "@bthwani/identity";

export function createCustomerNativeSession(store: NativeIdentityStore, rawOrigin: string | null) {
  const native = createNativeIdentitySession(store, rawOrigin, "customer");
  async function withRead<T extends { actorId: string }>(
    signal: AbortSignal, readOwner: (bearer: string, actorId: string) => Promise<T>, expectedActorId?: string,
  ): Promise<{ kind: "ready"; value: T; expiresAt: number } | { kind: "settled-error"; error: unknown; expiresAt: number } | { kind: "signed-out" | "unavailable" }> {
    const result = await native.executeOwner(signal, readOwner, expectedActorId);
    if (result.kind === "unavailable") return { kind: "unavailable" };
    if (result.kind === "signed-out" || result.kind === "context-changed" || result.kind === "settlement-denied") return { kind: "signed-out" };
    if (result.kind === "settlement-failed") {
      signal.throwIfAborted();
      if (result.error instanceof IdentityClientError && result.error.code === "OWNER_RESPONSE_STALE") return { kind: "unavailable" };
      throw result.error;
    }
    signal.throwIfAborted();
    // Identity settles the initiating context, not the business outcome.
    // An error may still mean an unknown effect; the receiving feature decides.
    if (!result.outcome.ok) return { kind: "settled-error", error: result.outcome.error, expiresAt: result.expiresAt };
    if (result.outcome.value.actorId !== result.actorId) return { kind: "unavailable" };
    return { kind: "ready", value: result.outcome.value, expiresAt: result.expiresAt };
  }
  return { read: native.read, requestCode: native.requestCode, verify: native.verify, signOut: native.signOut, withRead };
}

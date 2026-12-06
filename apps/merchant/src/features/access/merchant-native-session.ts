import { DshPublicError, isIsolatedDshOrigin } from "@bthwani/dsh";
import { createNativeIdentitySession, IdentityClientError, isIdentityActorId, isolatedIdentityStorageOrigin, type NativeIdentityStore } from "@bthwani/identity";

export function createMerchantNativeSession(store: NativeIdentityStore, rawOrigin: string | undefined) {
  const identity = isolatedIdentityStorageOrigin(rawOrigin, "http");
  const native = createNativeIdentitySession(store, rawOrigin, "merchant");
  async function withSession<T>(
    signal: AbortSignal, ownerOrigin: string | null | undefined, run: (bearer: string, origin: string) => Promise<T>, actorId: string, writing = false,
  ): Promise<T> {
    if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    // The selected owner is an independent transport boundary.
    if (!identity || !isIsolatedDshOrigin(ownerOrigin, "local") || new URL(ownerOrigin).port === new URL(identity).port) {
      throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    }
    const result = await native.executeOwner(signal, bearer => run(bearer, ownerOrigin), actorId);
    if (result.kind === "unavailable") throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    if (result.kind === "context-changed") throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    if (result.kind === "signed-out") throw new IdentityClientError(401, "UNAUTHORIZED");
    if (result.kind !== "settled" || signal.aborted) throw new DshPublicError(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
    if (!result.outcome.ok) throw result.outcome.error;
    return result.outcome.value;
  }
  return { read: native.read, requestCode: native.requestCode, verify: native.verify, signOut: native.signOut, withSession };
}

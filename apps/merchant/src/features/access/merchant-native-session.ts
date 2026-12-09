import { DshPublicError, isIsolatedDshOrigin, settleDshOwnerRefusal } from "@bthwani/dsh";
import { createNativeIdentitySession, IdentityClientError, isIdentityActorId, isolatedIdentityStorageOrigin, type NativeIdentityStore } from "@bthwani/identity";
import { isolatedWltAddress } from "@bthwani/wlt";

export function createMerchantNativeSession(store: NativeIdentityStore, rawOrigin: string | undefined) {
  const identity = isolatedIdentityStorageOrigin(rawOrigin, "http");
  const native = createNativeIdentitySession(store, rawOrigin, "merchant");
  async function withSession<T>(
    owner: "dsh" | "wlt", signal: AbortSignal, ownerOrigin: string | null | undefined,
    run: (bearer: string, origin: string) => Promise<T>, actorId: string, writing = false,
  ): Promise<Readonly<{ value: T; expiresAt: number }>> {
    if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    // The composition root selects the canonical Identity-bound native
    // endpoint. Each owner's SDK admits its own transport representation;
    // a DSH address check must not decide WLT availability.
    const port = owner === "wlt" ? isolatedWltAddress(ownerOrigin)?.port :
      owner === "dsh" && isIsolatedDshOrigin(ownerOrigin, "local") ? Number(new URL(ownerOrigin).port) : undefined;
    if (!identity || typeof ownerOrigin !== "string" || port === undefined || port === Number(new URL(identity).port)) {
      throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    }
    const result = await native.executeOwner(signal, bearer => run(bearer, ownerOrigin), actorId);
    if (result.kind === "unavailable") throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    if (result.kind === "context-changed") throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
    if (result.kind === "signed-out") throw new IdentityClientError(401, "UNAUTHORIZED");
    if (result.kind !== "settled" || signal.aborted) throw new DshPublicError(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
    if (!result.outcome.ok) {
      const error = result.outcome.error;
      const refusal = owner === "dsh" ? settleDshOwnerRefusal(error, result.expiresAt) : undefined;
      throw refusal ?? error;
    }
    return Object.freeze({ value: result.outcome.value, expiresAt: result.expiresAt });
  }
  return { read: native.read, requestCode: native.requestCode, verify: native.verify, signOut: native.signOut, withSession };
}

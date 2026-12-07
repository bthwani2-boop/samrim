import { DshPublicError, listCurrentMerchantStoreOrders, readOrderPreparation } from "@bthwani/dsh";
import { identitySessionClock } from "@bthwani/identity";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantSessionRemaining } from "../access/entry-access";
import type { MerchantOrderRead, OrderContent } from "./merchant-orders";

// The current DSH contract admits this directory only through the native owner
// session. Keep the initiating presentation receipt through asynchronous
// credential admission; never let renewal revive an expired read.
export function merchantOrderReader(actorId: string, storeId: string): MerchantOrderRead {
  return async (target, signal, session) => {
    function current() {
      signal.throwIfAborted();
      if (session.actorId !== actorId || session.role !== "merchant" || merchantSessionRemaining(session) <= 0) {
        throw new DshPublicError(401, "UNAUTHENTICATED");
      }
    }
    current();
    const result = await withNativeMerchantSession<OrderContent>("dsh", signal, async (bearer, origin) => {
      current();
      return target.kind === "list"
        ? { kind: "list", page: await listCurrentMerchantStoreOrders(origin, bearer, actorId, storeId, target.after?.orderId, signal) }
        : { kind: "detail", preparation: await readOrderPreparation(origin, bearer, storeId, target.orderId, signal) };
    }, actorId);
    current();
    if (result.expiresAt <= identitySessionClock(session)()) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
    return result;
  };
}

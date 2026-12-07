import { listCurrentCustomerOrders, readOrderPreparation } from "@bthwani/dsh";
import { createNativeCustomerOwner } from "../access/customer-owner-session";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import type { OrderReceipt, OrderTarget } from "./order-view";

const owner = createNativeCustomerOwner({
  origin: customerOwnerConfiguration.nativeDshOrigin,
  readAdmission: readCustomerAdmission, withRead: withVerifiedNativeCustomerRead,
});

export const verifyOrderSession = owner.verifySession;

export function readOrder(target: OrderTarget, signal: AbortSignal, actor?: string, after?: string): Promise<OrderReceipt> {
  return owner.execute<OrderReceipt["value"]>(signal, actor, false, async (origin, bearer, current, lifetime) => {
    if (target.kind === "list") {
      const page = await listCurrentCustomerOrders(origin, bearer, current, after, lifetime);
      return { actorId: page.actorId, content: { kind: "list", page } };
    }
    const preparation = await readOrderPreparation(origin, bearer, target.storeId, target.orderId, lifetime);
    return { actorId: current, content: { kind: "detail", preparation } };
  });
}

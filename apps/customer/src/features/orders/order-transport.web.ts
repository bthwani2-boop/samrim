import { createBrowserCustomerOrders, DshPublicError, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";
import type { OrderReceipt, OrderTarget } from "./order-view";

const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");

export async function verifyOrderSession(signal: AbortSignal, actor: string, familyId?: string) {
  if (!familyId) throw new DshPublicError(401, "UNAUTHORIZED");
  const receipt = await runCustomerOwnerOperation(signal, 15000,
    async (lifetime, _check, now, constrain) => {
      const before = await readCustomerBrowserAdmission(lifetime, actor, familyId, false, now);
      constrain(before.expiresAt, before.session);
      return before;
    },
    (error, interrupted, expired) => { if (expired) throw new DshPublicError(401, "UNAUTHORIZED"); if (interrupted) throw unavailable(); throw error; }, value => value.expiresAt);
  return receipt.session;
}

export async function readOrder(target: OrderTarget, signal: AbortSignal, actor?: string, after?: string, familyId?: string): Promise<OrderReceipt> {
  return runCustomerOwnerOperation(signal, 15000, async (lifetime, check, now, constrain) => {
    const { session, expiresAt } = await readCustomerBrowserAdmission(lifetime, actor, familyId, actor === undefined, now);
    constrain(expiresAt, session);
    check();
    const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    const orders = createBrowserCustomerOrders(identityOrigin, dshOrigin, session);
    let receipt: OrderReceipt;
    if (target.kind === "list") {
      const { value: page, expiresAt } = await orders.list(lifetime, after);
      receipt = { value: { actorId: session.actorId, familyId: session.familyId, content: { kind: "list", page } }, expiresAt };
    } else {
      const { value: preparation, expiresAt } = await orders.preparation(lifetime, target.storeId, target.orderId);
      receipt = { value: { actorId: session.actorId, familyId: session.familyId, content: { kind: "detail", preparation } }, expiresAt };
    }
    return receipt;
  }, (error, interrupted) => { if (interrupted) throw unavailable(); throw error; }, receipt => receipt.expiresAt);
}

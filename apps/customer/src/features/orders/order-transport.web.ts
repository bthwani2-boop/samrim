import { createBrowserCustomerOrders, DshPublicError } from "@bthwani/dsh";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { type OwnerOperationClock, runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";
import type { OrderReceipt, OrderTarget } from "./order-view";

const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");

async function currentSession(signal: AbortSignal, now: OwnerOperationClock, actor?: string, familyId?: string) {
  if ((actor === undefined) !== (familyId === undefined)) throw denied();
  const state = await readCustomerBrowserAdmission(signal, actor, familyId, actor === undefined, now);
  if (!state.enabled) throw unavailable();
  const session = state.session;
  if (!session || state.renewalRequired) throw denied();
  return session;
}

export async function verifyOrderSession(signal: AbortSignal, actor: string, familyId?: string) {
  if (!familyId) throw denied();
  return runCustomerOwnerOperation(signal, 15000, (lifetime, _check, now) => currentSession(lifetime, now, actor, familyId), (error, interrupted) => { if (interrupted) throw unavailable(); throw error; });
}

export async function readOrder(target: OrderTarget, signal: AbortSignal, actor?: string, after?: string, familyId?: string): Promise<OrderReceipt> {
  return runCustomerOwnerOperation(signal, 15000, async (lifetime, check, now) => {
    const session = await currentSession(lifetime, now, actor, familyId);
    check();
    const origins = customerBrowserOrigins();
    const orders = createBrowserCustomerOrders(origins.identity, origins.dsh, session);
    let receipt: OrderReceipt;
    if (target.kind === "list") {
      const { value: page, expiresAt } = await orders.list(lifetime, after);
      receipt = { value: { actorId: session.actorId, familyId: session.familyId, content: { kind: "list", page } }, expiresAt };
    } else {
      const { value: preparation, expiresAt } = await orders.preparation(lifetime, target.storeId, target.orderId);
      receipt = { value: { actorId: session.actorId, familyId: session.familyId, content: { kind: "detail", preparation } }, expiresAt };
    }
    return receipt;
  }, (error, interrupted) => { if (interrupted) throw unavailable(); throw error; }, (receipt, now) => {
    if (!Number.isFinite(receipt.expiresAt) || receipt.expiresAt <= now()) throw unavailable();
    return receipt;
  });
}

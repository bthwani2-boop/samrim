import { createBrowserCustomerOrders, DshPublicError } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import type { OrderReceipt, OrderTarget } from "./order-view";

const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");

async function currentSession(signal: AbortSignal, actor?: string, familyId?: string) {
  if (!usesDirectCustomerSession()) throw unavailable();
  if ((actor === undefined) !== (familyId === undefined)) throw denied();
  const identity = directCustomerSession();
  const expected = actor === undefined || familyId === undefined ? undefined : { actorId: actor, familyId };
  const state = expected === undefined ? await identity.renew(signal) : await identity.observe(signal, expected);
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  const session = state.session;
  const expiry = session && identitySessionExpiryMilliseconds(session.sessionExpiresAt);
  if (!session || expiry === null || expiry <= Date.now()) throw denied();
  return session;
}

export async function verifyOrderSession(signal: AbortSignal, actor: string, familyId?: string) {
  if (!familyId) throw denied();
  return currentSession(signal, actor, familyId);
}

export async function readOrder(target: OrderTarget, signal: AbortSignal, actor?: string, after?: string, familyId?: string): Promise<OrderReceipt> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const cutoff = performance.now() + 15000;
  const session = await currentSession(lifetime, actor, familyId);
  if (performance.now() >= cutoff) throw unavailable();
  const origins = directCustomerOwnerOrigins();
  const orders = createBrowserCustomerOrders(origins.identity, origins.dsh, session);
  let receipt: OrderReceipt;
  if (target.kind === "list") {
    const { value: page, expiresAt } = await orders.list(lifetime, after);
    receipt = { value: { actorId: session.actorId, familyId: session.familyId, content: { kind: "list", page } }, expiresAt };
  } else {
    const { value: preparation, expiresAt } = await orders.preparation(lifetime, target.storeId, target.orderId);
    receipt = { value: { actorId: session.actorId, familyId: session.familyId, content: { kind: "detail", preparation } }, expiresAt };
  }
  lifetime.throwIfAborted();
  if (performance.now() >= cutoff || receipt.expiresAt <= Date.now()) throw unavailable();
  return receipt;
}

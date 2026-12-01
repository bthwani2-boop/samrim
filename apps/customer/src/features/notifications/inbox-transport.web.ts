import { isNotificationId, parseNotificationPage, parseNotificationReadReceipt } from "@bthwani/dsh";
import { createWebCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";

const owner = createWebCustomerOwner(readCustomerAdmission, "/api/customer-auth/notifications", 8192);
export function readNotifications(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isNotificationId(after)) return Promise.reject(ownerInvalid());
  return owner.execute(signal, actor, new URLSearchParams(after ? { after } : {}), "GET",
    (value, current) => parseNotificationPage(value, current, after));
}
export function acknowledgeNotification(signal: AbortSignal, actor: string, id: string) {
  if (!isNotificationId(id) || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
  return owner.execute(signal, actor, new URLSearchParams({ eventId: id }), "POST",
    (value, current) => parseNotificationReadReceipt(value, current, id));
}

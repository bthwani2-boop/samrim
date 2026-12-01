import { DshPublicError, isDateTime, validOwnerActorId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

export type NotificationKind = "CAPTAIN_STANDING_APPROVED" | "CAPTAIN_STANDING_SUSPENDED" | "CAPTAIN_STANDING_REVOKED";
export type NotificationItem = Readonly<{ id: string; kind: NotificationKind; occurredAt: string; read: boolean }>;
export type NotificationPage = Readonly<{ actorId: string; items: NotificationItem[]; unreadCount: number; nextCursor?: string }>;
export type NotificationReadReceipt = Readonly<{ actorId: string; id: string; read: true }>;

export function isNotificationId(value: unknown): value is string {
  if (typeof value !== "string" || !/^captain-standing-[1-9][0-9]{0,18}$/.test(value)) return false;
  const version = BigInt(value.slice("captain-standing-".length));
  return version >= 2n && version <= 9223372036854775807n;
}
function invalid(): never {
  throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}
function kind(value: unknown): value is NotificationKind {
  return value === "CAPTAIN_STANDING_APPROVED" || value === "CAPTAIN_STANDING_SUSPENDED" || value === "CAPTAIN_STANDING_REVOKED";
}
function requireContext(actor: string, bearer: string): void {
  if (!validOwnerActorId(actor) || typeof bearer !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
}
export function parseNotificationPage(raw: unknown, actor: string, after?: string): NotificationPage {
  const value = ownerRecord(raw);
  if (!validOwnerActorId(actor) || (after !== undefined && !isNotificationId(after)) || !value) return invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  const received = ownerList(value.items, 20);
  if (!exactOwnerKeys(value, hasCursor ? ["actorId", "items", "unreadCount", "nextCursor"] : ["actorId", "items", "unreadCount"]) ||
      value.actorId !== actor || !received ||
      typeof value.unreadCount !== "number" || !Number.isSafeInteger(value.unreadCount) || value.unreadCount < 0) return invalid();
  const items: NotificationItem[] = [];
  const seen = new Set<string>();
  let unread = 0;
  for (const rawItem of received) {
    const item = ownerRecord(rawItem);
    if (!item || !exactOwnerKeys(item, ["id", "kind", "occurredAt", "read"]) || !isNotificationId(item.id) ||
        !kind(item.kind) || !isDateTime(item.occurredAt) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(item.occurredAt) ||
        item.occurredAt.startsWith("0000") || typeof item.read !== "boolean" || item.id === after || seen.has(item.id)) return invalid();
    const previous = items.at(-1);
    if (previous && (item.occurredAt > previous.occurredAt ||
        (item.occurredAt === previous.occurredAt && item.id >= previous.id))) return invalid();
    seen.add(item.id);
    if (!item.read) unread++;
    items.push({ id: item.id, kind: item.kind, occurredAt: item.occurredAt, read: item.read });
  }
  if (unread > value.unreadCount) return invalid();
  const page = { actorId: actor, items, unreadCount: value.unreadCount };
  if (!hasCursor) return page;
  if (items.length !== 20 || !isNotificationId(value.nextCursor) || value.nextCursor !== items.at(-1)?.id) return invalid();
  return { ...page, nextCursor: value.nextCursor };
}
export function parseNotificationReadReceipt(raw: unknown, actor: string, id: string): NotificationReadReceipt {
  const value = ownerRecord(raw);
  if (!validOwnerActorId(actor) || !isNotificationId(id) || !value || !exactOwnerKeys(value, ["actorId", "id", "read"]) ||
      value.actorId !== actor || value.id !== id || value.read !== true) return invalid();
  return { actorId: actor, id, read: true };
}
export async function listActorNotifications(origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal): Promise<NotificationPage> {
  requireContext(actor, bearer);
  if (after !== undefined && !isNotificationId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.listCurrentActorNotifications;
  const path = after === undefined ? operation.path : operation.path + "?after=" + after;
  return parseNotificationPage(await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal), actor, after);
}
export async function markActorNotificationRead(origin: string, bearer: string, actor: string, id: string, signal?: AbortSignal): Promise<NotificationReadReceipt> {
  requireContext(actor, bearer);
  if (!isNotificationId(id)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.markCurrentActorNotificationRead;
  try {
    return parseNotificationReadReceipt(await privateOwnerRequest(origin, operation.path.replace("{eventId}", id), bearer, operation.method, undefined, signal), actor, id);
  } catch (error) {
    if (error instanceof DshPublicError && [400, 401, 403, 404].includes(error.status)) throw error;
    throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
  }
}

import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { DshPublicError, isDateTime } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

export type NotificationKind = "CAPTAIN_STANDING_APPROVED" | "CAPTAIN_STANDING_SUSPENDED" | "CAPTAIN_STANDING_REVOKED" | "ORDER_READY";
export type NotificationItem = Readonly<{ id: string; kind: NotificationKind; occurredAt: string; read: boolean }>;
export type NotificationPage = Readonly<{ actorId: string; items: NotificationItem[]; unreadCount: number; nextCursor?: string }>;
export type NotificationReadReceipt = Readonly<{ actorId: string; id: string; read: true }>;

const pageSize = 20;
const eventPrefix = "captain-standing-";

export function isNotificationId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (/^order-ready-[a-f0-9]{32}$/.test(value)) return true;
  if (!/^captain-standing-[1-9][0-9]{0,18}$/.test(value)) return false;
  const version = BigInt(value.slice(eventPrefix.length));
  return version >= 2n && version <= 9223372036854775807n;
}

function invalid(): never {
  throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}

function isNotificationKind(id: string, value: unknown): value is NotificationKind {
  if (id.startsWith("order-ready-")) return value === "ORDER_READY";
  return value === "CAPTAIN_STANDING_APPROVED" || value === "CAPTAIN_STANDING_SUSPENDED" || value === "CAPTAIN_STANDING_REVOKED";
}

function requireContext(actor: string, bearer: string): void {
  if (!isIdentityActorId(actor) || !isIdentityCredential(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
}

function parseItem(raw: unknown): NotificationItem {
  const item = ownerRecord(raw);
  if (!item || !exactOwnerKeys(item, ["id", "kind", "occurredAt", "read"]) || !isNotificationId(item.id) ||
      !isNotificationKind(item.id, item.kind) || !isDateTime(item.occurredAt) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(item.occurredAt) ||
      item.occurredAt.startsWith("0000") || typeof item.read !== "boolean") return invalid();
  return { id: item.id, kind: item.kind, occurredAt: item.occurredAt, read: item.read };
}

export function parseNotificationPage(raw: unknown, actor: string, after?: string): NotificationPage {
  if (!isIdentityActorId(actor) || (after !== undefined && !isNotificationId(after))) return invalid();
  const value = ownerRecord(raw);
  if (!value) return invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  if (!exactOwnerKeys(value, hasCursor ? ["actorId", "items", "unreadCount", "nextCursor"] : ["actorId", "items", "unreadCount"]) ||
      value.actorId !== actor || typeof value.unreadCount !== "number" ||
      !Number.isSafeInteger(value.unreadCount) || value.unreadCount < 0) return invalid();
  const received = ownerList(value.items, pageSize);
  if (!received) return invalid();

  const items: NotificationItem[] = [];
  const seen = new Set<string>();
  let unread = 0;
  for (const rawItem of received) {
    const item = parseItem(rawItem);
    const previous = items.at(-1);
    if (item.id === after || seen.has(item.id) ||
        (previous && (item.occurredAt > previous.occurredAt ||
          (item.occurredAt === previous.occurredAt && item.id >= previous.id)))) return invalid();
    seen.add(item.id);
    if (!item.read) unread++;
    items.push(item);
  }

  // The owner's total and rows come from one repeatable-read snapshot.
  // Only a first page without a continuation is the entire inbox.
  const complete = after === undefined && !hasCursor;
  if (unread > value.unreadCount || (complete && unread !== value.unreadCount)) return invalid();

  const page: NotificationPage = { actorId: actor, items, unreadCount: value.unreadCount };
  if (!hasCursor) return page;
  if (items.length !== pageSize || !isNotificationId(value.nextCursor) || value.nextCursor !== items.at(-1)?.id) return invalid();
  return { ...page, nextCursor: value.nextCursor };
}

export function parseNotificationReadReceipt(raw: unknown, actor: string, id: string): NotificationReadReceipt {
  const value = ownerRecord(raw);
  if (!isIdentityActorId(actor) || !isNotificationId(id) || !value || !exactOwnerKeys(value, ["actorId", "id", "read"]) ||
      value.actorId !== actor || value.id !== id || value.read !== true) return invalid();
  return { actorId: actor, id, read: true };
}

export async function listActorNotifications(origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal, includeOrderReadiness = false): Promise<NotificationPage> {
  requireContext(actor, bearer);
  if (after !== undefined && !isNotificationId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.listCurrentActorNotifications;
  const query = new URLSearchParams();
  if (after !== undefined) query.set("after", after);
  if (includeOrderReadiness) query.set("includeOrderReadiness", "1");
  const path = query.size ? operation.path + "?" + query.toString() : operation.path;
  const page = parseNotificationPage(await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal), actor, after);
  if (!includeOrderReadiness && page.items.some(item => item.kind === "ORDER_READY")) return invalid();
  return page;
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

import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isDateTime } from "./owner-datetime.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";

export type NotificationKind = "CAPTAIN_STANDING_APPROVED" | "CAPTAIN_STANDING_SUSPENDED" | "CAPTAIN_STANDING_REVOKED" | "ORDER_READY";
export type NotificationItem = Readonly<{ id: string; kind: NotificationKind; occurredAt: string; read: boolean }>;
export type NotificationPage = Readonly<{ actorId: string; items: readonly NotificationItem[]; unreadCount: number; nextCursor?: string }>;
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

// All callers consume detached, immutable admitted DSH facts. Freezing
// only the envelope would leave its event membership and facts writable.
function parseItem(raw: unknown): NotificationItem {
  const item = captureJsonRecord(raw);
  if (!item || !exactJsonKeys(item, ["id", "kind", "occurredAt", "read"]) || !isNotificationId(item.id) ||
      !isNotificationKind(item.id, item.kind) || !isDateTime(item.occurredAt) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(item.occurredAt) ||
      item.occurredAt.startsWith("0000") || typeof item.read !== "boolean") return invalid();
  return Object.freeze({ id: item.id, kind: item.kind, occurredAt: item.occurredAt, read: item.read });
}

export function parseNotificationPage(raw: unknown, actor: string, after?: string): NotificationPage {
  if (!isIdentityActorId(actor) || (after !== undefined && !isNotificationId(after))) return invalid();
  const value = captureJsonRecord(raw);
  if (!value) return invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  if (!exactJsonKeys(value, hasCursor ? ["actorId", "items", "unreadCount", "nextCursor"] : ["actorId", "items", "unreadCount"]) ||
      value.actorId !== actor || typeof value.unreadCount !== "number" ||
      !Number.isSafeInteger(value.unreadCount) || value.unreadCount < 0) return invalid();
  const received = captureJsonArray(value.items, pageSize);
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

  // Only a complete first page covers every unread row in the owner snapshot.
  if (unread > value.unreadCount ||
      (after === undefined && !hasCursor && unread !== value.unreadCount)) return invalid();
  let nextCursor: string | undefined;
  if (hasCursor) {
    if (items.length !== pageSize || !isNotificationId(value.nextCursor) || value.nextCursor !== items.at(-1)?.id) return invalid();
    nextCursor = value.nextCursor;
  }
  return Object.freeze({ actorId: actor, items: Object.freeze(items), unreadCount: value.unreadCount,
    ...(nextCursor === undefined ? {} : { nextCursor }) });
}

export function parseNotificationReadReceipt(raw: unknown, actor: string, id: string): NotificationReadReceipt {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || !isNotificationId(id) || !value || !exactJsonKeys(value, ["actorId", "id", "read"]) ||
      value.actorId !== actor || value.id !== id || value.read !== true) return invalid();
  return Object.freeze({ actorId: actor, id, read: true });
}

function requireContext(actor: string, bearer: string): void {
  if (!isIdentityActorId(actor) || !isIdentityCredential(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
}

function notificationPath(after?: string, includeOrderReadiness = false): string {
  if (after !== undefined && !isNotificationId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
  const query = new URLSearchParams();
  if (after !== undefined) query.set("after", after);
  if (includeOrderReadiness) query.set("includeOrderReadiness", "1");
  const path = dshOperations.listCurrentActorNotifications.path;
  return query.size ? path + "?" + query.toString() : path;
}

function notificationPage(raw: unknown, actor: string, after: string | undefined, includeOrders: boolean): NotificationPage {
  const page = parseNotificationPage(raw, actor, after);
  if (!includeOrders && page.items.some(item => item.kind === "ORDER_READY")) return invalid();
  return page;
}

function acknowledgementPath(id: string): string {
  if (!isNotificationId(id)) throw new DshPublicError(400, "INVALID_REQUEST");
  return dshOperations.markCurrentActorNotificationRead.path.replace("{eventId}", id);
}

function unknownAcknowledgement(error: unknown): never {
  if (error instanceof DshPublicError && [400, 401, 403, 404].includes(error.status)) throw error;
  throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
}

export async function listActorNotifications(origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal, includeOrderReadiness = false): Promise<NotificationPage> {
  requireContext(actor, bearer);
  const path = notificationPath(after, includeOrderReadiness);
  return notificationPage(await privateOwnerRequest(origin, path, bearer, "GET", undefined, signal), actor, after, includeOrderReadiness);
}

export async function markActorNotificationRead(origin: string, bearer: string, actor: string, id: string, signal?: AbortSignal): Promise<NotificationReadReceipt> {
  requireContext(actor, bearer);
  const path = acknowledgementPath(id);
  try {
    return parseNotificationReadReceipt(await privateOwnerRequest(origin, path, bearer, "POST", undefined, signal), actor, id);
  } catch (error) {
    return unknownAcknowledgement(error);
  }
}

/** The initiating family constrains access. Identity grants only the
 * selected operation; DSH owns recipient authorization and all durable facts. */
export function createBrowserActorNotifications(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["captain", "customer"]);
  const { actorId, role } = admitted;
  return {
    list(signal: AbortSignal, after?: string, includeOrderReadiness = false) {
      if (role === "captain" && (includeOrderReadiness || after?.startsWith("order-ready-"))) throw new DshPublicError(400, "INVALID_REQUEST");
      return execute(signal, "listCurrentActorNotifications", notificationPath(after, includeOrderReadiness), undefined,
        raw => notificationPage(raw, actorId, after, includeOrderReadiness), 8192);
    },
    acknowledge(signal: AbortSignal, id: string, dispatch?: () => void) {
      if (role === "captain" && id.startsWith("order-ready-")) throw new DshPublicError(400, "INVALID_REQUEST");
      return execute(signal, "markCurrentActorNotificationRead", acknowledgementPath(id), undefined,
        raw => parseNotificationReadReceipt(raw, actorId, id), 8192, dispatch);
    },
  };
}

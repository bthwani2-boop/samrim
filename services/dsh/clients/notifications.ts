import { type BrowserIdentitySession, createBrowserIdentitySession, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { DshPublicError, isDateTime } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { browserOwnerRequest, privateOwnerRequest } from "./private-owner-request.ts";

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

/** The initiating family is a constraint. Identity grants only the selected
 * operation; DSH owns recipient authorization and the notification records. */
export function createBrowserActorNotifications(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const { actorId, familyId, role, sessionExpiresAt } = session;
  if (!isIdentityActorId(actorId) || (role !== "captain" && role !== "customer")) throw new DshPublicError(401, "UNAUTHENTICATED");
  const family = Object.freeze({ actorId, familyId });
  const initialExpiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const identity = createBrowserIdentitySession(identityOrigin, role);

  async function execute<T>(signal: AbortSignal, operation: "listCurrentActorNotifications" | "markCurrentActorNotificationRead",
    path: string, parse: (raw: unknown) => T): Promise<{ value: T; expiresAt: number }> {
    const mutation = operation === "markCurrentActorNotificationRead";
    if (initialExpiry === null || initialExpiry <= Date.now()) throw new DshPublicError(401, "UNAUTHENTICATED");
    const { grant, expiresAt: grantExpiry } = await identity.authorizeOwner(signal, family, operation);
    signal.throwIfAborted();
    let result: { value: T } | undefined;
    let failure: unknown;
    try {
      result = { value: parse(await browserOwnerRequest(dshOrigin, path, grant, dshOperations[operation].method, undefined, signal, 8192)) };
    } catch (error) { failure = error; }
    let expiresAt: number;
    try {
      signal.throwIfAborted();
      const after = await identity.observe(signal, family);
      signal.throwIfAborted();
      const expiry = after.session && identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
      if (!after.enabled || !after.session || expiry === null || grantExpiry <= Date.now()) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      expiresAt = Math.min(initialExpiry, expiry);
      if (expiresAt <= Date.now()) throw new DshPublicError(401, "UNAUTHENTICATED");
    } catch (error) {
      if (mutation) throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
      throw error;
    }
    if (!result) {
      if (mutation) return unknownAcknowledgement(failure);
      throw failure;
    }
    return { value: result.value, expiresAt };
  }

  return {
    list(signal: AbortSignal, after?: string, includeOrderReadiness = false) {
      if (role === "captain" && (includeOrderReadiness || after?.startsWith("order-ready-"))) throw new DshPublicError(400, "INVALID_REQUEST");
      return execute(signal, "listCurrentActorNotifications", notificationPath(after, includeOrderReadiness),
        raw => notificationPage(raw, actorId, after, includeOrderReadiness));
    },
    acknowledge(signal: AbortSignal, id: string) {
      if (role === "captain" && id.startsWith("order-ready-")) throw new DshPublicError(400, "INVALID_REQUEST");
      return execute(signal, "markCurrentActorNotificationRead", acknowledgementPath(id),
        raw => parseNotificationReadReceipt(raw, actorId, id));
    },
  };
}

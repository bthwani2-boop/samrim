import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isDateTime, ownerDateTimeParts, ownerTimestampFitsStorage } from "./owner-datetime.ts";
import { isDshOperationId, trimOwnerWhitespace, utf8Within } from "./wire-values.ts";

export type CaptainDispatchOffer = Readonly<{
  offerId: string;
  orderId: string;
  coarseDeliveryArea: string;
  offeredAt: string;
  expiresAt: string;
}>;

export type CaptainDispatchOfferList = Readonly<{
  actorId: string;
  items: readonly CaptainDispatchOffer[];
}>;

export type AcceptDispatchOfferReceipt = Readonly<{
  actorId: string;
  offerId: string;
  assignmentId: string;
  state: "ASSIGNED" | "REPLAYED";
}>;

export type DeclineDispatchOfferReceipt = Readonly<{
  actorId: string;
  offerId: string;
  state: "DECLINED" | "REPLAYED";
}>;

export type CaptainActiveAssignment = Readonly<{
  assignmentId: string;
  orderId: string;
  offerId: string | null;
  assignedByActorId: string;
  assignedAt: string;
}>;

export type CaptainActiveAssignmentView = Readonly<{
  actorId: string;
  assignment: CaptainActiveAssignment | null;
}>;

function validDispatchOrderId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("order-") &&
    value.length >= 7 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);
}

function validCoarseArea(value: unknown): value is string {
  if (typeof value !== "string" || !utf8Within(value, 480) ||
      trimOwnerWhitespace(value) !== value || /\p{Cc}/u.test(value)) return false;
  const length = Array.from(value).length;
  return length >= 2 && length <= 120;
}

// Compare persisted owner times without discarding PostgreSQL microseconds.
// Date.parse alone accepts impossible calendar days and truncates fractions.
function storedOfferTime(value: unknown): value is string {
  return isDateTime(value) && ownerTimestampFitsStorage(value);
}

function laterOfferTime(later: string, earlier: string): boolean {
  const a = ownerDateTimeParts(later), b = ownerDateTimeParts(earlier);
  const aSecond = Date.parse(a.wholeSecond), bSecond = Date.parse(b.wholeSecond);
  return aSecond > bSecond || (aSecond === bSecond &&
    a.significantFraction.padEnd(6, "0") > b.significantFraction.padEnd(6, "0"));
}

function parseOffer(value: unknown): CaptainDispatchOffer {
  const fields = captureJsonRecord(value, ["offerId", "orderId", "coarseDeliveryArea", "offeredAt", "expiresAt"]);
  if (!fields) throw new DshPublicError(502, "INVALID_DISPATCH_OFFER");
  const { offerId, orderId, coarseDeliveryArea, offeredAt, expiresAt } = fields;
  if (!isDshOperationId(offerId) || !validDispatchOrderId(orderId) ||
      !validCoarseArea(coarseDeliveryArea) || !storedOfferTime(offeredAt) ||
      !storedOfferTime(expiresAt) || !laterOfferTime(expiresAt, offeredAt)) {
    throw new DshPublicError(502, "INVALID_DISPATCH_OFFER");
  }
  return Object.freeze({ offerId, orderId, coarseDeliveryArea, offeredAt, expiresAt });
}

export function parseCaptainDispatchOfferList(value: unknown, expectedActorId: string): CaptainDispatchOfferList {
  const fields = captureJsonRecord(value, ["actorId", "items"]);
  if (!fields || !isIdentityActorId(expectedActorId) || fields.actorId !== expectedActorId) {
    throw new DshPublicError(502, "INVALID_DISPATCH_OFFER_LIST");
  }
  const rawItems = captureJsonArray(fields.items, 50);
  if (!rawItems) throw new DshPublicError(502, "INVALID_DISPATCH_OFFER_LIST");
  const items = rawItems.map(parseOffer);
  if (new Set(items.map(item => item.offerId)).size !== items.length) {
    throw new DshPublicError(502, "INVALID_DISPATCH_OFFER_LIST");
  }
  return Object.freeze({ actorId: expectedActorId, items: Object.freeze(items) });
}

export function parseAcceptDispatchOfferReceipt(
  value: unknown,
  expectedActorId: string,
  expectedOfferId: string,
  expectedAssignmentId: string,
): AcceptDispatchOfferReceipt {
  const fields = captureJsonRecord(value, ["actorId", "offerId", "assignmentId", "state"]);
  if (!fields || !isIdentityActorId(expectedActorId) ||
      !isDshOperationId(expectedOfferId) || !isDshOperationId(expectedAssignmentId) ||
      fields.actorId !== expectedActorId || fields.offerId !== expectedOfferId ||
      fields.assignmentId !== expectedAssignmentId ||
      (fields.state !== "ASSIGNED" && fields.state !== "REPLAYED")) {
    throw new DshPublicError(502, "INVALID_DISPATCH_ACCEPT_RECEIPT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    offerId: expectedOfferId,
    assignmentId: expectedAssignmentId,
    state: fields.state,
  });
}

export function parseDeclineDispatchOfferReceipt(
  value: unknown,
  expectedActorId: string,
  expectedOfferId: string,
): DeclineDispatchOfferReceipt {
  const fields = captureJsonRecord(value, ["actorId", "offerId", "state"]);
  if (!fields || !isIdentityActorId(expectedActorId) || !isDshOperationId(expectedOfferId) ||
      fields.actorId !== expectedActorId || fields.offerId !== expectedOfferId ||
      (fields.state !== "DECLINED" && fields.state !== "REPLAYED")) {
    throw new DshPublicError(502, "INVALID_DISPATCH_DECLINE_RECEIPT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    offerId: expectedOfferId,
    state: fields.state,
  });
}

export function parseCaptainActiveAssignmentView(
  value: unknown,
  expectedActorId: string,
): CaptainActiveAssignmentView {
  const fields = captureJsonRecord(value, ["actorId", "assignment"]);
  if (!fields || !isIdentityActorId(expectedActorId) || fields.actorId !== expectedActorId) {
    throw new DshPublicError(502, "INVALID_CAPTAIN_ACTIVE_ASSIGNMENT");
  }
  if (fields.assignment === null) {
    return Object.freeze({ actorId: expectedActorId, assignment: null });
  }
  const row = captureJsonRecord(fields.assignment, [
    "assignmentId",
    "orderId",
    "offerId",
    "assignedByActorId",
    "assignedAt",
  ]);
  if (
    !row ||
    !isDshOperationId(row.assignmentId) ||
    !validDispatchOrderId(row.orderId) ||
    (row.offerId !== null && !isDshOperationId(row.offerId)) ||
    !isIdentityActorId(row.assignedByActorId) ||
    !storedOfferTime(row.assignedAt)
  ) {
    throw new DshPublicError(502, "INVALID_CAPTAIN_ACTIVE_ASSIGNMENT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    assignment: Object.freeze({
      assignmentId: row.assignmentId,
      orderId: row.orderId,
      offerId: row.offerId,
      assignedByActorId: row.assignedByActorId,
      assignedAt: row.assignedAt,
    }),
  });
}

export async function getCurrentCaptainActiveAssignment(
  baseUrl: string,
  bearer: string,
  actorId: string,
  signal?: AbortSignal,
): Promise<CaptainActiveAssignmentView> {
  if (!isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const { method, path } = dshOperations.getCurrentCaptainActiveAssignment;
  const raw = await privateOwnerRequest(baseUrl, path, bearer, method, undefined, signal);
  return parseCaptainActiveAssignmentView(raw, actorId);
}

export async function listCurrentCaptainDispatchOffers(
  baseUrl: string,
  bearer: string,
  actorId: string,
  signal?: AbortSignal,
): Promise<CaptainDispatchOfferList> {
  if (!isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const { method, path } = dshOperations.listCurrentCaptainDispatchOffers;
  const raw = await privateOwnerRequest(baseUrl, path, bearer, method, undefined, signal);
  return parseCaptainDispatchOfferList(raw, actorId);
}

export async function acceptCurrentCaptainDispatchOffer(
  baseUrl: string,
  bearer: string,
  actorId: string,
  offerId: string,
  assignmentId: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<AcceptDispatchOfferReceipt> {
  if (!isIdentityActorId(actorId) || !isDshOperationId(offerId) || !isDshOperationId(assignmentId) || !isDshOperationId(operationId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.acceptCurrentCaptainDispatchOffer;
  const raw = await privateOwnerRequest(
    baseUrl,
    path.replace("{offerID}", offerId),
    bearer,
    method,
    { assignmentId, operationId },
    signal,
  );
  return parseAcceptDispatchOfferReceipt(raw, actorId, offerId, assignmentId);
}

export async function declineCurrentCaptainDispatchOffer(
  baseUrl: string,
  bearer: string,
  actorId: string,
  offerId: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<DeclineDispatchOfferReceipt> {
  if (!isIdentityActorId(actorId) || !isDshOperationId(offerId) || !isDshOperationId(operationId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.declineCurrentCaptainDispatchOffer;
  const raw = await privateOwnerRequest(
    baseUrl,
    path.replace("{offerID}", offerId),
    bearer,
    method,
    { operationId },
    signal,
  );
  return parseDeclineDispatchOfferReceipt(raw, actorId, offerId);
}

/** Browser-grant Captain dispatch client bound to one verified Identity Captain session. */
export function createBrowserCaptainDispatch(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const access = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["captain"]);
  return {
    getActiveAssignment(signal: AbortSignal) {
      return access.execute(
        signal,
        "getCurrentCaptainActiveAssignment",
        dshOperations.getCurrentCaptainActiveAssignment.path,
        undefined,
        raw => parseCaptainActiveAssignmentView(raw, access.session.actorId),
        4096,
      );
    },
    listOffers(signal: AbortSignal) {
      return access.execute(
        signal,
        "listCurrentCaptainDispatchOffers",
        dshOperations.listCurrentCaptainDispatchOffers.path,
        undefined,
        raw => parseCaptainDispatchOfferList(raw, access.session.actorId),
        65536,
      );
    },
    acceptOffer(signal: AbortSignal, offerId: string, assignmentId: string, operationId: string) {
      if (!isDshOperationId(offerId) || !isDshOperationId(assignmentId) || !isDshOperationId(operationId)) {
        return Promise.reject(new DshPublicError(400, "INVALID_REQUEST"));
      }
      return access.execute(
        signal,
        "acceptCurrentCaptainDispatchOffer",
        dshOperations.acceptCurrentCaptainDispatchOffer.path.replace("{offerID}", offerId),
        { assignmentId, operationId },
        raw => parseAcceptDispatchOfferReceipt(raw, access.session.actorId, offerId, assignmentId),
        4096,
      );
    },
    declineOffer(signal: AbortSignal, offerId: string, operationId: string) {
      if (!isDshOperationId(offerId) || !isDshOperationId(operationId)) {
        return Promise.reject(new DshPublicError(400, "INVALID_REQUEST"));
      }
      return access.execute(
        signal,
        "declineCurrentCaptainDispatchOffer",
        dshOperations.declineCurrentCaptainDispatchOffer.path.replace("{offerID}", offerId),
        { operationId },
        raw => parseDeclineDispatchOfferReceipt(raw, access.session.actorId, offerId),
        4096,
      );
    },
  };
}

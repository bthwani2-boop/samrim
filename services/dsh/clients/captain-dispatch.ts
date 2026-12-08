import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId } from "./wire-values.ts";

const orderIdPattern = /^order-[A-Za-z0-9._-]{1,122}$/;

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

function parseOffer(value: unknown): CaptainDispatchOffer {
  const fields = captureJsonRecord(value, ["offerId", "orderId", "coarseDeliveryArea", "offeredAt", "expiresAt"]);
  if (!fields) throw new DshPublicError(502, "INVALID_DISPATCH_OFFER");
  const { offerId, orderId, coarseDeliveryArea, offeredAt, expiresAt } = fields;
  if (
    !isDshOperationId(offerId) ||
    typeof orderId !== "string" ||
    !orderIdPattern.test(orderId) ||
    typeof coarseDeliveryArea !== "string" ||
    coarseDeliveryArea.trim().length < 2 ||
    coarseDeliveryArea.length > 120 ||
    typeof offeredAt !== "string" ||
    Number.isNaN(Date.parse(offeredAt)) ||
    typeof expiresAt !== "string" ||
    Number.isNaN(Date.parse(expiresAt))
  ) {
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
  const items = Object.freeze(rawItems.map(parseOffer));
  return Object.freeze({ actorId: expectedActorId, items });
}

export function parseAcceptDispatchOfferReceipt(
  value: unknown,
  expectedActorId: string,
  expectedOfferId: string,
  expectedAssignmentId: string,
): AcceptDispatchOfferReceipt {
  const fields = captureJsonRecord(value, ["actorId", "offerId", "assignmentId", "state"]);
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    fields.offerId !== expectedOfferId ||
    fields.assignmentId !== expectedAssignmentId ||
    (fields.state !== "ASSIGNED" && fields.state !== "REPLAYED")
  ) {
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
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    fields.offerId !== expectedOfferId ||
    (fields.state !== "DECLINED" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_DISPATCH_DECLINE_RECEIPT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    offerId: expectedOfferId,
    state: fields.state,
  });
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

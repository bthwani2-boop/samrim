import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId, isPublicId } from "./wire-values.ts";

const orderIdPattern = /^order-[A-Za-z0-9._-]{1,122}$/;
const proofDigestPattern = /^[0-9a-f]{64}$/;
const controlCharPattern = /[\p{Cc}]/u;

function isValidNotes(value: unknown): value is string {
  return typeof value === "string" && !controlCharPattern.test(value) && Array.from(value).length <= 300;
}

export type DeliveryOutcomeCode = "DELIVERED" | "FAILED_RETURNED_TO_STORE";

export type ConfirmStoreHandoffReceipt = Readonly<{
  actorId: string;
  storeId: string;
  orderId: string;
  assignmentId: string;
  state: "HANDOFF_CONFIRMED" | "REPLAYED";
}>;

export type CompleteCaptainPickupReceipt = Readonly<{
  actorId: string;
  assignmentId: string;
  state: "PICKED_UP" | "REPLAYED";
}>;

export type RecordDeliveryOutcomeReceipt = Readonly<{
  actorId: string;
  assignmentId: string;
  outcome: DeliveryOutcomeCode;
  state: DeliveryOutcomeCode | "REPLAYED";
}>;

export type CompleteCustomerPickupReceipt = Readonly<{
  actorId: string;
  storeId: string;
  orderId: string;
  customerActorId: string;
  state: "PICKED_UP_BY_CUSTOMER" | "REPLAYED";
}>;

export function parseConfirmStoreHandoffReceipt(
  value: unknown,
  expectedActorId: string,
  expectedStoreId: string,
  expectedOrderId: string,
  expectedAssignmentId: string,
): ConfirmStoreHandoffReceipt {
  const fields = captureJsonRecord(value, ["actorId", "storeId", "orderId", "assignmentId", "state"]);
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    fields.storeId !== expectedStoreId ||
    fields.orderId !== expectedOrderId ||
    fields.assignmentId !== expectedAssignmentId ||
    (fields.state !== "HANDOFF_CONFIRMED" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_HANDOFF_RECEIPT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    storeId: expectedStoreId,
    orderId: expectedOrderId,
    assignmentId: expectedAssignmentId,
    state: fields.state,
  });
}

export function parseCompleteCaptainPickupReceipt(
  value: unknown,
  expectedActorId: string,
  expectedAssignmentId: string,
): CompleteCaptainPickupReceipt {
  const fields = captureJsonRecord(value, ["actorId", "assignmentId", "state"]);
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    fields.assignmentId !== expectedAssignmentId ||
    (fields.state !== "PICKED_UP" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_CAPTAIN_PICKUP_RECEIPT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    assignmentId: expectedAssignmentId,
    state: fields.state,
  });
}

export function parseRecordDeliveryOutcomeReceipt(
  value: unknown,
  expectedActorId: string,
  expectedAssignmentId: string,
  expectedOutcome: DeliveryOutcomeCode,
): RecordDeliveryOutcomeReceipt {
  const fields = captureJsonRecord(value, ["actorId", "assignmentId", "outcome", "state"]);
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    fields.assignmentId !== expectedAssignmentId ||
    fields.outcome !== expectedOutcome ||
    (fields.state !== "DELIVERED" && fields.state !== "FAILED_RETURNED_TO_STORE" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_DELIVERY_OUTCOME_RECEIPT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    assignmentId: expectedAssignmentId,
    outcome: expectedOutcome,
    state: fields.state,
  });
}

export function parseCompleteCustomerPickupReceipt(
  value: unknown,
  expectedActorId: string,
  expectedStoreId: string,
  expectedOrderId: string,
  expectedCustomerActorId: string,
): CompleteCustomerPickupReceipt {
  const fields = captureJsonRecord(value, ["actorId", "storeId", "orderId", "customerActorId", "state"]);
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    fields.storeId !== expectedStoreId ||
    fields.orderId !== expectedOrderId ||
    fields.customerActorId !== expectedCustomerActorId ||
    (fields.state !== "PICKED_UP_BY_CUSTOMER" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_CUSTOMER_PICKUP_RECEIPT");
  }
  return Object.freeze({
    actorId: expectedActorId,
    storeId: expectedStoreId,
    orderId: expectedOrderId,
    customerActorId: expectedCustomerActorId,
    state: fields.state,
  });
}

export async function confirmMerchantStoreOrderHandoff(
  baseUrl: string,
  bearer: string,
  actorId: string,
  storeId: string,
  orderId: string,
  input: Readonly<{ assignmentId: string; operationId: string; itemCount: number }>,
  signal?: AbortSignal,
): Promise<ConfirmStoreHandoffReceipt> {
  if (
    !isIdentityActorId(actorId) ||
    !isPublicId(storeId) ||
    !orderIdPattern.test(orderId) ||
    !isDshOperationId(input.assignmentId) ||
    !isDshOperationId(input.operationId) ||
    !Number.isInteger(input.itemCount) ||
    input.itemCount < 1 ||
    input.itemCount > 10000
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.confirmMerchantStoreOrderHandoff;
  const resolved = path.replace("{storeID}", storeId).replace("{orderID}", orderId);
  const raw = await privateOwnerRequest(
    baseUrl,
    resolved,
    bearer,
    method as "POST",
    { assignmentId: input.assignmentId, operationId: input.operationId, itemCount: input.itemCount },
    signal,
    [200],
    4096,
  );
  return parseConfirmStoreHandoffReceipt(raw, actorId, storeId, orderId, input.assignmentId);
}

export async function completeCurrentCaptainOrderPickup(
  baseUrl: string,
  bearer: string,
  actorId: string,
  assignmentId: string,
  input: Readonly<{ operationId: string; proofDigest: string }>,
  signal?: AbortSignal,
): Promise<CompleteCaptainPickupReceipt> {
  if (
    !isIdentityActorId(actorId) ||
    !isDshOperationId(assignmentId) ||
    !isDshOperationId(input.operationId) ||
    !proofDigestPattern.test(input.proofDigest)
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.completeCurrentCaptainOrderPickup;
  const resolved = path.replace("{assignmentID}", assignmentId);
  const raw = await privateOwnerRequest(
    baseUrl,
    resolved,
    bearer,
    method as "POST",
    { operationId: input.operationId, proofDigest: input.proofDigest },
    signal,
    [200],
    4096,
  );
  return parseCompleteCaptainPickupReceipt(raw, actorId, assignmentId);
}

export async function recordCurrentCaptainDeliveryOutcome(
  baseUrl: string,
  bearer: string,
  actorId: string,
  assignmentId: string,
  input: Readonly<{ outcome: DeliveryOutcomeCode; operationId: string; proofDigest: string; notes: string }>,
  signal?: AbortSignal,
): Promise<RecordDeliveryOutcomeReceipt> {
  if (
    !isIdentityActorId(actorId) ||
    !isDshOperationId(assignmentId) ||
    (input.outcome !== "DELIVERED" && input.outcome !== "FAILED_RETURNED_TO_STORE") ||
    !isDshOperationId(input.operationId) ||
    !proofDigestPattern.test(input.proofDigest) ||
    !isValidNotes(input.notes)
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.recordCurrentCaptainDeliveryOutcome;
  const resolved = path.replace("{assignmentID}", assignmentId);
  const raw = await privateOwnerRequest(
    baseUrl,
    resolved,
    bearer,
    method as "POST",
    { outcome: input.outcome, operationId: input.operationId, proofDigest: input.proofDigest, notes: input.notes },
    signal,
    [200],
    4096,
  );
  return parseRecordDeliveryOutcomeReceipt(raw, actorId, assignmentId, input.outcome);
}

export async function completeMerchantStoreCustomerPickup(
  baseUrl: string,
  bearer: string,
  actorId: string,
  storeId: string,
  orderId: string,
  input: Readonly<{ customerActorId: string; operationId: string; proofDigest: string }>,
  signal?: AbortSignal,
): Promise<CompleteCustomerPickupReceipt> {
  if (
    !isIdentityActorId(actorId) ||
    !isPublicId(storeId) ||
    !orderIdPattern.test(orderId) ||
    !isIdentityActorId(input.customerActorId) ||
    !isDshOperationId(input.operationId) ||
    !proofDigestPattern.test(input.proofDigest)
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.completeMerchantStoreCustomerPickup;
  const resolved = path.replace("{storeID}", storeId).replace("{orderID}", orderId);
  const raw = await privateOwnerRequest(
    baseUrl,
    resolved,
    bearer,
    method as "POST",
    { customerActorId: input.customerActorId, operationId: input.operationId, proofDigest: input.proofDigest },
    signal,
    [200],
    4096,
  );
  return parseCompleteCustomerPickupReceipt(raw, actorId, storeId, orderId, input.customerActorId);
}

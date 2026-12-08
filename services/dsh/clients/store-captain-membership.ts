import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isCaptainStandingActorId, isDshOperationId, isPublicId } from "./wire-values.ts";

const maxSafeVersion = 9007199254740991;
const controlCharPattern = /[\p{Cc}]/u;

function isValidTrimmedText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string" || value !== value.trim() || controlCharPattern.test(value)) {
    return false;
  }
  const length = Array.from(value).length;
  return length >= min && length <= max;
}

export type MerchantMembershipChangeStatus = "ACTIVE" | "SUSPENDED" | "REMOVED";

export type InviteStoreCaptainReceipt = Readonly<{
  actorId: string;
  storeId: string;
  invitationId: string;
  captainActorId: string;
  state: "INVITED" | "REPLAYED";
}>;

export type CaptainStoreInvitation = Readonly<{
  invitationId: string;
  storeId: string;
  invitedByActorId: string;
  labelName: string;
  invitedAt: string;
  expiresAt: string;
}>;

export type CaptainStoreInvitationList = Readonly<{
  actorId: string;
  items: readonly CaptainStoreInvitation[];
}>;

export type AcceptStoreInvitationReceipt = Readonly<{
  actorId: string;
  invitationId: string;
  state: "ACCEPTED" | "REPLAYED";
}>;

export type DeclineStoreInvitationReceipt = Readonly<{
  actorId: string;
  invitationId: string;
  state: "DECLINED" | "REPLAYED";
}>;

export type CaptainStoreMembership = Readonly<{
  storeId: string;
  captainActorId: string;
  status: "ACTIVE";
  version: number;
  sourceInvitationId: string;
  updatedAt: string;
}>;

export type CaptainStoreMembershipList = Readonly<{
  actorId: string;
  items: readonly CaptainStoreMembership[];
}>;

export type LeaveStoreMembershipReceipt = Readonly<{
  actorId: string;
  storeId: string;
  status: "LEFT";
  state: "LEFT" | "REPLAYED";
}>;

export type ChangeStoreCaptainMembershipReceipt = Readonly<{
  actorId: string;
  storeId: string;
  captainActorId: string;
  newStatus: MerchantMembershipChangeStatus;
  state: MerchantMembershipChangeStatus | "REPLAYED";
}>;

function parseInvitation(value: unknown): CaptainStoreInvitation {
  const fields = captureJsonRecord(value, ["invitationId", "storeId", "invitedByActorId", "labelName", "invitedAt", "expiresAt"]);
  if (
    !fields ||
    !isDshOperationId(fields.invitationId) ||
    !isPublicId(fields.storeId) ||
    !isIdentityActorId(fields.invitedByActorId) ||
    !isValidTrimmedText(fields.labelName, 2, 100) ||
    typeof fields.invitedAt !== "string" ||
    Number.isNaN(Date.parse(fields.invitedAt)) ||
    typeof fields.expiresAt !== "string" ||
    Number.isNaN(Date.parse(fields.expiresAt))
  ) {
    throw new DshPublicError(502, "INVALID_STORE_INVITATION");
  }
  return Object.freeze({
    invitationId: fields.invitationId,
    storeId: fields.storeId,
    invitedByActorId: fields.invitedByActorId,
    labelName: fields.labelName,
    invitedAt: fields.invitedAt,
    expiresAt: fields.expiresAt,
  });
}

function parseMembership(value: unknown): CaptainStoreMembership {
  const fields = captureJsonRecord(value, ["storeId", "captainActorId", "status", "version", "sourceInvitationId", "updatedAt"]);
  if (
    !fields ||
    !isPublicId(fields.storeId) ||
    !isIdentityActorId(fields.captainActorId) ||
    fields.status !== "ACTIVE" ||
    typeof fields.version !== "number" ||
    !Number.isInteger(fields.version) ||
    fields.version < 1 ||
    fields.version > maxSafeVersion ||
    !isDshOperationId(fields.sourceInvitationId) ||
    typeof fields.updatedAt !== "string" ||
    Number.isNaN(Date.parse(fields.updatedAt))
  ) {
    throw new DshPublicError(502, "INVALID_STORE_MEMBERSHIP");
  }
  return Object.freeze({
    storeId: fields.storeId,
    captainActorId: fields.captainActorId,
    status: "ACTIVE",
    version: fields.version,
    sourceInvitationId: fields.sourceInvitationId,
    updatedAt: fields.updatedAt,
  });
}

export function parseCaptainStoreInvitationList(value: unknown, expectedActorId: string): CaptainStoreInvitationList {
  const fields = captureJsonRecord(value, ["actorId", "items"]);
  if (!fields || !isIdentityActorId(expectedActorId) || fields.actorId !== expectedActorId) {
    throw new DshPublicError(502, "INVALID_STORE_INVITATION_LIST");
  }
  const rawItems = captureJsonArray(fields.items, 50);
  if (!rawItems) throw new DshPublicError(502, "INVALID_STORE_INVITATION_LIST");
  return Object.freeze({ actorId: expectedActorId, items: Object.freeze(rawItems.map(parseInvitation)) });
}

export function parseCaptainStoreMembershipList(value: unknown, expectedActorId: string): CaptainStoreMembershipList {
  const fields = captureJsonRecord(value, ["actorId", "items"]);
  if (!fields || !isIdentityActorId(expectedActorId) || fields.actorId !== expectedActorId) {
    throw new DshPublicError(502, "INVALID_STORE_MEMBERSHIP_LIST");
  }
  const rawItems = captureJsonArray(fields.items, 50);
  if (!rawItems) throw new DshPublicError(502, "INVALID_STORE_MEMBERSHIP_LIST");
  return Object.freeze({ actorId: expectedActorId, items: Object.freeze(rawItems.map(parseMembership)) });
}

export async function inviteMerchantStoreCaptain(
  baseUrl: string,
  bearer: string,
  actorId: string,
  storeId: string,
  input: Readonly<{ invitationId: string; captainActorId: string; operationId: string; labelName: string; expiresAt: string }>,
  signal?: AbortSignal,
): Promise<InviteStoreCaptainReceipt> {
  if (
    !isIdentityActorId(actorId) ||
    !isPublicId(storeId) ||
    !isDshOperationId(input.invitationId) ||
    !isIdentityActorId(input.captainActorId) ||
    !isDshOperationId(input.operationId) ||
    !isValidTrimmedText(input.labelName, 2, 100) ||
    Number.isNaN(Date.parse(input.expiresAt))
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.inviteMerchantStoreCaptain;
  const raw = await privateOwnerRequest(
    baseUrl,
    path.replace("{storeID}", storeId),
    bearer,
    method as "POST",
    input,
    signal,
    [200],
    4096,
  );
  const fields = captureJsonRecord(raw, ["actorId", "storeId", "invitationId", "captainActorId", "state"]);
  if (
    !fields ||
    fields.actorId !== actorId ||
    fields.storeId !== storeId ||
    fields.invitationId !== input.invitationId ||
    fields.captainActorId !== input.captainActorId ||
    (fields.state !== "INVITED" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_INVITE_RECEIPT");
  }
  return Object.freeze({
    actorId,
    storeId,
    invitationId: input.invitationId,
    captainActorId: input.captainActorId,
    state: fields.state,
  });
}

export async function listCurrentCaptainStoreInvitations(
  baseUrl: string,
  bearer: string,
  actorId: string,
  signal?: AbortSignal,
): Promise<CaptainStoreInvitationList> {
  if (!isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const { method, path } = dshOperations.listCurrentCaptainStoreInvitations;
  const raw = await privateOwnerRequest(baseUrl, path, bearer, method as "GET", undefined, signal, [200], 65536);
  return parseCaptainStoreInvitationList(raw, actorId);
}

export async function acceptCurrentCaptainStoreInvitation(
  baseUrl: string,
  bearer: string,
  actorId: string,
  invitationId: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<AcceptStoreInvitationReceipt> {
  if (!isIdentityActorId(actorId) || !isDshOperationId(invitationId) || !isDshOperationId(operationId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.acceptCurrentCaptainStoreInvitation;
  const raw = await privateOwnerRequest(
    baseUrl,
    path.replace("{invitationID}", invitationId),
    bearer,
    method as "POST",
    { operationId },
    signal,
    [200],
    4096,
  );
  const fields = captureJsonRecord(raw, ["actorId", "invitationId", "state"]);
  if (!fields || fields.actorId !== actorId || fields.invitationId !== invitationId || (fields.state !== "ACCEPTED" && fields.state !== "REPLAYED")) {
    throw new DshPublicError(502, "INVALID_INVITATION_ACCEPT_RECEIPT");
  }
  return Object.freeze({ actorId, invitationId, state: fields.state });
}

export async function declineCurrentCaptainStoreInvitation(
  baseUrl: string,
  bearer: string,
  actorId: string,
  invitationId: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<DeclineStoreInvitationReceipt> {
  if (!isIdentityActorId(actorId) || !isDshOperationId(invitationId) || !isDshOperationId(operationId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.declineCurrentCaptainStoreInvitation;
  const raw = await privateOwnerRequest(
    baseUrl,
    path.replace("{invitationID}", invitationId),
    bearer,
    method as "POST",
    { operationId },
    signal,
    [200],
    4096,
  );
  const fields = captureJsonRecord(raw, ["actorId", "invitationId", "state"]);
  if (!fields || fields.actorId !== actorId || fields.invitationId !== invitationId || (fields.state !== "DECLINED" && fields.state !== "REPLAYED")) {
    throw new DshPublicError(502, "INVALID_INVITATION_DECLINE_RECEIPT");
  }
  return Object.freeze({ actorId, invitationId, state: fields.state });
}

export async function listCurrentCaptainStoreMemberships(
  baseUrl: string,
  bearer: string,
  actorId: string,
  signal?: AbortSignal,
): Promise<CaptainStoreMembershipList> {
  if (!isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const { method, path } = dshOperations.listCurrentCaptainStoreMemberships;
  const raw = await privateOwnerRequest(baseUrl, path, bearer, method as "GET", undefined, signal, [200], 65536);
  return parseCaptainStoreMembershipList(raw, actorId);
}

export async function leaveCurrentCaptainStoreMembership(
  baseUrl: string,
  bearer: string,
  actorId: string,
  storeId: string,
  input: Readonly<{ expectedVersion: number; operationId: string; reason: string }>,
  signal?: AbortSignal,
): Promise<LeaveStoreMembershipReceipt> {
  if (
    !isIdentityActorId(actorId) ||
    !isPublicId(storeId) ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 1 ||
    input.expectedVersion >= maxSafeVersion ||
    !isDshOperationId(input.operationId) ||
    !isValidTrimmedText(input.reason, 1, 300)
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.leaveCurrentCaptainStoreMembership;
  const raw = await privateOwnerRequest(
    baseUrl,
    path.replace("{storeID}", storeId),
    bearer,
    method as "POST",
    input,
    signal,
    [200],
    4096,
  );
  const fields = captureJsonRecord(raw, ["actorId", "storeId", "status", "state"]);
  if (
    !fields ||
    fields.actorId !== actorId ||
    fields.storeId !== storeId ||
    fields.status !== "LEFT" ||
    (fields.state !== "LEFT" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_LEAVE_MEMBERSHIP_RECEIPT");
  }
  return Object.freeze({ actorId, storeId, status: "LEFT", state: fields.state });
}

export async function changeMerchantStoreCaptainMembership(
  baseUrl: string,
  bearer: string,
  actorId: string,
  storeId: string,
  captainActorId: string,
  input: Readonly<{ expectedVersion: number; newStatus: MerchantMembershipChangeStatus; operationId: string; reason: string }>,
  signal?: AbortSignal,
): Promise<ChangeStoreCaptainMembershipReceipt> {
  if (
    !isIdentityActorId(actorId) ||
    !isPublicId(storeId) ||
    !isCaptainStandingActorId(captainActorId) ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 1 ||
    input.expectedVersion >= maxSafeVersion ||
    (input.newStatus !== "ACTIVE" && input.newStatus !== "SUSPENDED" && input.newStatus !== "REMOVED") ||
    !isDshOperationId(input.operationId) ||
    !isValidTrimmedText(input.reason, 1, 300)
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { method, path } = dshOperations.changeMerchantStoreCaptainMembership;
  const resolved = path.replace("{storeID}", storeId).replace("{captainActorId}", encodeURIComponent(captainActorId));
  const raw = await privateOwnerRequest(baseUrl, resolved, bearer, method as "PATCH", input, signal, [200], 4096);
  const fields = captureJsonRecord(raw, ["actorId", "storeId", "captainActorId", "newStatus", "state"]);
  if (
    !fields ||
    fields.actorId !== actorId ||
    fields.storeId !== storeId ||
    fields.captainActorId !== captainActorId ||
    fields.newStatus !== input.newStatus ||
    (fields.state !== "ACTIVE" && fields.state !== "SUSPENDED" && fields.state !== "REMOVED" && fields.state !== "REPLAYED")
  ) {
    throw new DshPublicError(502, "INVALID_MEMBERSHIP_CHANGE_RECEIPT");
  }
  return Object.freeze({ actorId, storeId, captainActorId, newStatus: input.newStatus, state: fields.state });
}

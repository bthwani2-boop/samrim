import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isDateTime, isLaterStoredOwnerDateTime, isStoredOwnerDateTime } from "./owner-datetime.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isCaptainStandingActorId, isDshOperationId, isPublicId, trimOwnerWhitespace, utf8Within } from "./wire-values.ts";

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

export type InviteStoreCaptainInput = Readonly<{
  invitationId: string; captainActorId: string; operationId: string; labelName: string; expiresAt: string;
}>;
export type LeaveStoreMembershipInput = Readonly<{ expectedVersion: number; operationId: string; reason: string }>;
export type ChangeStoreCaptainMembershipInput = LeaveStoreMembershipInput & Readonly<{ newStatus: MerchantMembershipChangeStatus }>;

const maxSafeVersion = Number.MAX_SAFE_INTEGER;
const listLimit = 50;
const listBytes = 65536;
const receiptBytes = 4096;
const invalidRequest = () => new DshPublicError(400, "INVALID_REQUEST");
const invalidOwner = (code: string) => new DshPublicError(502, code);

function validText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string" || !utf8Within(value, max * 4) ||
      trimOwnerWhitespace(value) !== value || /\p{Cc}/u.test(value)) return false;
  const length = Array.from(value).length;
  return length >= min && length <= max;
}

function validVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validChangeStatus(value: unknown): value is MerchantMembershipChangeStatus {
  return value === "ACTIVE" || value === "SUSPENDED" || value === "REMOVED";
}

function requireActor(actorId: string): void {
  if (!isIdentityActorId(actorId)) throw invalidRequest();
}

function requireStore(actorId: string, storeId: string): void {
  requireActor(actorId);
  if (!isPublicId(storeId)) throw invalidRequest();
}

function requireDecision(actorId: string, invitationId: string, operationId: string): void {
  requireActor(actorId);
  if (!isDshOperationId(invitationId) || !isDshOperationId(operationId)) throw invalidRequest();
}

/** Capture the exact immutable request before asynchronous owner admission.
 * Never validate one caller object and later serialize/compare another. */
function inviteInput(actorId: string, storeId: string, input: unknown): InviteStoreCaptainInput {
  requireStore(actorId, storeId);
  const fields = captureJsonRecord(input, ["invitationId", "captainActorId", "operationId", "labelName", "expiresAt"]);
  if (!fields || !isDshOperationId(fields.invitationId) || !isIdentityActorId(fields.captainActorId) ||
      !isDshOperationId(fields.operationId) || !validText(fields.labelName, 2, 100) ||
      !isDateTime(fields.expiresAt)) throw invalidRequest();
  return Object.freeze({
    invitationId: fields.invitationId, captainActorId: fields.captainActorId,
    operationId: fields.operationId, labelName: fields.labelName, expiresAt: fields.expiresAt,
  });
}

function membershipInput(actorId: string, storeId: string, input: unknown): LeaveStoreMembershipInput {
  requireStore(actorId, storeId);
  const fields = captureJsonRecord(input, ["expectedVersion", "operationId", "reason"]);
  if (!fields || !validVersion(fields.expectedVersion) || fields.expectedVersion >= maxSafeVersion ||
      !isDshOperationId(fields.operationId) || !validText(fields.reason, 1, 300)) throw invalidRequest();
  return Object.freeze({ expectedVersion: fields.expectedVersion, operationId: fields.operationId, reason: fields.reason });
}

function changeInput(actorId: string, storeId: string, captainActorId: string, input: unknown): ChangeStoreCaptainMembershipInput {
  if (!isCaptainStandingActorId(captainActorId)) throw invalidRequest();
  const fields = captureJsonRecord(input, ["expectedVersion", "operationId", "reason", "newStatus"]);
  if (!fields || !validChangeStatus(fields.newStatus)) throw invalidRequest();
  const common = membershipInput(actorId, storeId, {
    expectedVersion: fields.expectedVersion, operationId: fields.operationId, reason: fields.reason,
  });
  return Object.freeze({ ...common, newStatus: fields.newStatus });
}

function parseInvitation(value: unknown): CaptainStoreInvitation {
  const fields = captureJsonRecord(value, ["invitationId", "storeId", "invitedByActorId", "labelName", "invitedAt", "expiresAt"]);
  if (!fields || !isDshOperationId(fields.invitationId) || !isPublicId(fields.storeId) ||
      !isIdentityActorId(fields.invitedByActorId) || !validText(fields.labelName, 2, 100) ||
      !isStoredOwnerDateTime(fields.invitedAt) || !isStoredOwnerDateTime(fields.expiresAt) ||
      !isLaterStoredOwnerDateTime(fields.expiresAt, fields.invitedAt)) {
    throw invalidOwner("INVALID_STORE_INVITATION");
  }
  return Object.freeze({
    invitationId: fields.invitationId, storeId: fields.storeId, invitedByActorId: fields.invitedByActorId,
    labelName: fields.labelName, invitedAt: fields.invitedAt, expiresAt: fields.expiresAt,
  });
}

function parseMembership(value: unknown, actorId: string): CaptainStoreMembership {
  const fields = captureJsonRecord(value, ["storeId", "captainActorId", "status", "version", "sourceInvitationId", "updatedAt"]);
  if (!fields || !isPublicId(fields.storeId) || fields.captainActorId !== actorId ||
      fields.status !== "ACTIVE" || !validVersion(fields.version) ||
      !isDshOperationId(fields.sourceInvitationId) || !isStoredOwnerDateTime(fields.updatedAt)) {
    throw invalidOwner("INVALID_STORE_MEMBERSHIP");
  }
  return Object.freeze({
    storeId: fields.storeId, captainActorId: actorId, status: "ACTIVE", version: fields.version,
    sourceInvitationId: fields.sourceInvitationId, updatedAt: fields.updatedAt,
  });
}

function parseList<T>(value: unknown, actorId: string, code: string, parse: (item: unknown) => T,
  keys: readonly ((item: T) => string)[]): Readonly<{ actorId: string; items: readonly T[] }> {
  const fields = captureJsonRecord(value, ["actorId", "items"]);
  if (!fields || !isIdentityActorId(actorId) || fields.actorId !== actorId) throw invalidOwner(code);
  const rawItems = captureJsonArray(fields.items, listLimit);
  if (!rawItems) throw invalidOwner(code);
  const items = rawItems.map(parse);
  if (keys.some(key => new Set(items.map(key)).size !== items.length)) throw invalidOwner(code);
  return Object.freeze({ actorId, items: Object.freeze(items) });
}

export function parseCaptainStoreInvitationList(value: unknown, expectedActorId: string): CaptainStoreInvitationList {
  return parseList(value, expectedActorId, "INVALID_STORE_INVITATION_LIST", parseInvitation,
    [item => item.invitationId, item => item.storeId]);
}

export function parseCaptainStoreMembershipList(value: unknown, expectedActorId: string): CaptainStoreMembershipList {
  return parseList(value, expectedActorId, "INVALID_STORE_MEMBERSHIP_LIST", item => parseMembership(item, expectedActorId),
    [item => item.storeId, item => item.sourceInvitationId]);
}

function parseInviteReceipt(value: unknown, actorId: string, storeId: string, input: InviteStoreCaptainInput): InviteStoreCaptainReceipt {
  const fields = captureJsonRecord(value, ["actorId", "storeId", "invitationId", "captainActorId", "state"]);
  if (!fields || fields.actorId !== actorId || fields.storeId !== storeId ||
      fields.invitationId !== input.invitationId || fields.captainActorId !== input.captainActorId ||
      (fields.state !== "INVITED" && fields.state !== "REPLAYED")) throw invalidOwner("INVALID_INVITE_RECEIPT");
  return Object.freeze({
    actorId, storeId, invitationId: input.invitationId, captainActorId: input.captainActorId, state: fields.state,
  });
}

function parseDecisionReceipt<S extends "ACCEPTED" | "DECLINED">(value: unknown, actorId: string, invitationId: string, expected: S):
  Readonly<{ actorId: string; invitationId: string; state: S | "REPLAYED" }> {
  const fields = captureJsonRecord(value, ["actorId", "invitationId", "state"]);
  if (!fields || fields.actorId !== actorId || fields.invitationId !== invitationId ||
      (fields.state !== expected && fields.state !== "REPLAYED")) {
    throw invalidOwner(expected === "ACCEPTED" ? "INVALID_INVITATION_ACCEPT_RECEIPT" : "INVALID_INVITATION_DECLINE_RECEIPT");
  }
  return Object.freeze({ actorId, invitationId, state: fields.state === "REPLAYED" ? "REPLAYED" : expected });
}

function parseLeaveReceipt(value: unknown, actorId: string, storeId: string): LeaveStoreMembershipReceipt {
  const fields = captureJsonRecord(value, ["actorId", "storeId", "status", "state"]);
  if (!fields || fields.actorId !== actorId || fields.storeId !== storeId || fields.status !== "LEFT" ||
      (fields.state !== "LEFT" && fields.state !== "REPLAYED")) throw invalidOwner("INVALID_LEAVE_MEMBERSHIP_RECEIPT");
  return Object.freeze({ actorId, storeId, status: "LEFT", state: fields.state });
}

function parseChangeReceipt(value: unknown, actorId: string, storeId: string, captainActorId: string,
  input: ChangeStoreCaptainMembershipInput): ChangeStoreCaptainMembershipReceipt {
  const fields = captureJsonRecord(value, ["actorId", "storeId", "captainActorId", "newStatus", "state"]);
  if (!fields || fields.actorId !== actorId || fields.storeId !== storeId || fields.captainActorId !== captainActorId ||
      fields.newStatus !== input.newStatus || (fields.state !== input.newStatus && fields.state !== "REPLAYED")) {
    throw invalidOwner("INVALID_MEMBERSHIP_CHANGE_RECEIPT");
  }
  return Object.freeze({ actorId, storeId, captainActorId, newStatus: input.newStatus, state: fields.state === "REPLAYED" ? "REPLAYED" : input.newStatus });
}

/** The same fixed owner operations, captured inputs and receipt parsers
 * govern native bearer and browser owner-grant transports. */
export async function inviteMerchantStoreCaptain(baseUrl: string, bearer: string, actorId: string, storeId: string,
  input: InviteStoreCaptainInput, signal?: AbortSignal): Promise<InviteStoreCaptainReceipt> {
  const body = inviteInput(actorId, storeId, input);
  const { method, path } = dshOperations.inviteMerchantStoreCaptain;
  const raw = await privateOwnerRequest(baseUrl, path.replace("{storeID}", storeId), bearer, method, body, signal, [200], receiptBytes);
  return parseInviteReceipt(raw, actorId, storeId, body);
}

export async function listCurrentCaptainStoreInvitations(baseUrl: string, bearer: string, actorId: string,
  signal?: AbortSignal): Promise<CaptainStoreInvitationList> {
  requireActor(actorId);
  const { method, path } = dshOperations.listCurrentCaptainStoreInvitations;
  return parseCaptainStoreInvitationList(await privateOwnerRequest(baseUrl, path, bearer, method, undefined, signal, [200], listBytes), actorId);
}

export async function acceptCurrentCaptainStoreInvitation(baseUrl: string, bearer: string, actorId: string,
  invitationId: string, operationId: string, signal?: AbortSignal): Promise<AcceptStoreInvitationReceipt> {
  requireDecision(actorId, invitationId, operationId);
  const { method, path } = dshOperations.acceptCurrentCaptainStoreInvitation;
  const raw = await privateOwnerRequest(baseUrl, path.replace("{invitationID}", invitationId), bearer, method, { operationId }, signal, [200], receiptBytes);
  return parseDecisionReceipt(raw, actorId, invitationId, "ACCEPTED");
}

export async function declineCurrentCaptainStoreInvitation(baseUrl: string, bearer: string, actorId: string,
  invitationId: string, operationId: string, signal?: AbortSignal): Promise<DeclineStoreInvitationReceipt> {
  requireDecision(actorId, invitationId, operationId);
  const { method, path } = dshOperations.declineCurrentCaptainStoreInvitation;
  const raw = await privateOwnerRequest(baseUrl, path.replace("{invitationID}", invitationId), bearer, method, { operationId }, signal, [200], receiptBytes);
  return parseDecisionReceipt(raw, actorId, invitationId, "DECLINED");
}

export async function listCurrentCaptainStoreMemberships(baseUrl: string, bearer: string, actorId: string,
  signal?: AbortSignal): Promise<CaptainStoreMembershipList> {
  requireActor(actorId);
  const { method, path } = dshOperations.listCurrentCaptainStoreMemberships;
  return parseCaptainStoreMembershipList(await privateOwnerRequest(baseUrl, path, bearer, method, undefined, signal, [200], listBytes), actorId);
}

export async function leaveCurrentCaptainStoreMembership(baseUrl: string, bearer: string, actorId: string, storeId: string,
  input: LeaveStoreMembershipInput, signal?: AbortSignal): Promise<LeaveStoreMembershipReceipt> {
  const body = membershipInput(actorId, storeId, input);
  const { method, path } = dshOperations.leaveCurrentCaptainStoreMembership;
  const raw = await privateOwnerRequest(baseUrl, path.replace("{storeID}", storeId), bearer, method, body, signal, [200], receiptBytes);
  return parseLeaveReceipt(raw, actorId, storeId);
}

export async function changeMerchantStoreCaptainMembership(baseUrl: string, bearer: string, actorId: string, storeId: string,
  captainActorId: string, input: ChangeStoreCaptainMembershipInput, signal?: AbortSignal): Promise<ChangeStoreCaptainMembershipReceipt> {
  const body = changeInput(actorId, storeId, captainActorId, input);
  const { method, path } = dshOperations.changeMerchantStoreCaptainMembership;
  const resolved = path.replace("{storeID}", storeId).replace("{captainActorId}", encodeURIComponent(captainActorId));
  const raw = await privateOwnerRequest(baseUrl, resolved, bearer, method, body, signal, [200], receiptBytes);
  return parseChangeReceipt(raw, actorId, storeId, captainActorId, body);
}

export function createBrowserCaptainStoreMembership(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const access = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["captain"]);
  const actorId = access.session.actorId;
  return Object.freeze({
    listInvitations(signal: AbortSignal) {
      return access.execute(signal, "listCurrentCaptainStoreInvitations", dshOperations.listCurrentCaptainStoreInvitations.path,
        undefined, raw => parseCaptainStoreInvitationList(raw, actorId), listBytes);
    },
    listMemberships(signal: AbortSignal) {
      return access.execute(signal, "listCurrentCaptainStoreMemberships", dshOperations.listCurrentCaptainStoreMemberships.path,
        undefined, raw => parseCaptainStoreMembershipList(raw, actorId), listBytes);
    },
    async acceptInvitation(signal: AbortSignal, invitationId: string, operationId: string, dispatch: () => void = () => {}) {
      requireDecision(actorId, invitationId, operationId);
      return access.execute(signal, "acceptCurrentCaptainStoreInvitation",
        dshOperations.acceptCurrentCaptainStoreInvitation.path.replace("{invitationID}", invitationId),
        { operationId }, raw => parseDecisionReceipt(raw, actorId, invitationId, "ACCEPTED"), receiptBytes, dispatch);
    },
    async declineInvitation(signal: AbortSignal, invitationId: string, operationId: string, dispatch: () => void = () => {}) {
      requireDecision(actorId, invitationId, operationId);
      return access.execute(signal, "declineCurrentCaptainStoreInvitation",
        dshOperations.declineCurrentCaptainStoreInvitation.path.replace("{invitationID}", invitationId),
        { operationId }, raw => parseDecisionReceipt(raw, actorId, invitationId, "DECLINED"), receiptBytes, dispatch);
    },
    async leaveMembership(signal: AbortSignal, storeId: string, input: LeaveStoreMembershipInput, dispatch: () => void = () => {}) {
      const body = membershipInput(actorId, storeId, input);
      return access.execute(signal, "leaveCurrentCaptainStoreMembership",
        dshOperations.leaveCurrentCaptainStoreMembership.path.replace("{storeID}", storeId),
        body, raw => parseLeaveReceipt(raw, actorId, storeId), receiptBytes, dispatch);
    },
  });
}

export function createBrowserMerchantStoreCaptainMembership(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const access = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["merchant"]);
  const actorId = access.session.actorId;
  return Object.freeze({
    async invite(signal: AbortSignal, storeId: string, input: InviteStoreCaptainInput, dispatch: () => void = () => {}) {
      const body = inviteInput(actorId, storeId, input);
      return access.execute(signal, "inviteMerchantStoreCaptain", dshOperations.inviteMerchantStoreCaptain.path.replace("{storeID}", storeId),
        body, raw => parseInviteReceipt(raw, actorId, storeId, body), receiptBytes, dispatch);
    },
    async change(signal: AbortSignal, storeId: string, captainActorId: string, input: ChangeStoreCaptainMembershipInput, dispatch: () => void = () => {}) {
      const body = changeInput(actorId, storeId, captainActorId, input);
      const path = dshOperations.changeMerchantStoreCaptainMembership.path.replace("{storeID}", storeId)
        .replace("{captainActorId}", encodeURIComponent(captainActorId));
      return access.execute(signal, "changeMerchantStoreCaptainMembership", path, body,
        raw => parseChangeReceipt(raw, actorId, storeId, captainActorId, body), receiptBytes, dispatch);
    },
  });
}

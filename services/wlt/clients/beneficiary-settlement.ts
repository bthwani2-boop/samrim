import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { commonOwnerRejectionCode, readBrowserOwner, readOwner, requestIsolatedAgreementCommand } from "./transport.ts";

const providerIdPattern = /^[a-z0-9-]{2,64}$/;
const roles = ["merchant", "captain"] as const;
const identifierTypes = ["PHONE", "ACCOUNT", "WALLET_ID"] as const;
const statuses = ["VERIFIED", "REVOKED"] as const;

export type BeneficiaryRole = (typeof roles)[number];
export type DestinationIdentifierType = (typeof identifierTypes)[number];
export type DestinationStatus = (typeof statuses)[number];

export type BeneficiaryDestination = Readonly<{
  destinationId: string;
  providerId: string;
  identifierType: DestinationIdentifierType;
  receivingIdentifier: string;
  officialName: string;
  status: DestinationStatus;
}>;

export type BeneficiaryDestinationReadback = Readonly<{
  actorId: string;
  beneficiaryRole: BeneficiaryRole;
  destination: BeneficiaryDestination | null;
}>;

export type BeneficiaryDestinationInput = Readonly<{
  operationId: string;
  providerId: string;
  identifierType: DestinationIdentifierType;
  receivingIdentifier: string;
  officialName: string;
  status: DestinationStatus;
  reason: string;
}>;

export type BeneficiaryDestinationReceipt = Readonly<{
  actorId: string;
  beneficiaryRole: BeneficiaryRole;
  destinationId: string;
  operationId: string;
  status: DestinationStatus;
  state: "RECORDED" | "REPLAYED";
}>;

function validText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string" || value.trim() !== value) return false;
  let count = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
    count++;
  }
  return count >= min && count <= max;
}

function parseDestinationObject(value: unknown): BeneficiaryDestination {
  const data = captureJsonRecord(value, [
    "destinationId", "providerId", "identifierType",
    "receivingIdentifier", "officialName", "status",
  ]);
  if (
    !data ||
    !fundingIdValid(data.destinationId) ||
    typeof data.providerId !== "string" || !providerIdPattern.test(data.providerId) ||
    !identifierTypes.includes(data.identifierType as DestinationIdentifierType) ||
    !validText(data.receivingIdentifier, 4, 128) ||
    !validText(data.officialName, 2, 160) ||
    !statuses.includes(data.status as DestinationStatus)
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    destinationId: data.destinationId,
    providerId: data.providerId,
    identifierType: data.identifierType as DestinationIdentifierType,
    receivingIdentifier: data.receivingIdentifier,
    officialName: data.officialName,
    status: data.status as DestinationStatus,
  });
}

export function parseBeneficiaryDestinationReadback(
  value: unknown,
  actorId: string,
  beneficiaryRole: BeneficiaryRole,
): BeneficiaryDestinationReadback {
  const data = captureJsonRecord(value, ["actorId", "beneficiaryRole", "destination"]);
  if (
    !data ||
    !isIdentityActorId(actorId) ||
    !roles.includes(beneficiaryRole) ||
    data.actorId !== actorId ||
    data.beneficiaryRole !== beneficiaryRole
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    actorId,
    beneficiaryRole,
    destination: data.destination === null ? null : parseDestinationObject(data.destination),
  });
}

export function prepareBeneficiaryDestinationInput(input: BeneficiaryDestinationInput): BeneficiaryDestinationInput {
  const receivingIdentifier = input.receivingIdentifier.trim();
  const officialName = input.officialName.trim();
  const reason = input.reason.trim();
  if (
    !fundingIdValid(input.operationId) ||
    !providerIdPattern.test(input.providerId) ||
    !identifierTypes.includes(input.identifierType) ||
    !validText(receivingIdentifier, 4, 128) ||
    !validText(officialName, 2, 160) ||
    !statuses.includes(input.status) ||
    !validText(reason, 1, 300)
  ) {
    throw new WltReadError(400);
  }
  return Object.freeze({
    operationId: input.operationId,
    providerId: input.providerId,
    identifierType: input.identifierType,
    receivingIdentifier,
    officialName,
    status: input.status,
    reason,
  });
}

export function parseBeneficiaryDestinationReceipt(
  value: unknown,
  expected: Readonly<{ actorId: string; beneficiaryRole: BeneficiaryRole; operationId: string; status: DestinationStatus }>,
): BeneficiaryDestinationReceipt {
  const data = captureJsonRecord(value, [
    "actorId", "beneficiaryRole", "destinationId", "operationId", "status", "state",
  ]);
  if (
    !data ||
    data.actorId !== expected.actorId ||
    data.beneficiaryRole !== expected.beneficiaryRole ||
    data.destinationId !== expected.operationId ||
    data.operationId !== expected.operationId ||
    data.status !== expected.status ||
    (data.state !== "RECORDED" && data.state !== "REPLAYED")
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    actorId: expected.actorId,
    beneficiaryRole: expected.beneficiaryRole,
    destinationId: expected.operationId,
    operationId: expected.operationId,
    status: expected.status,
    state: data.state,
  });
}

function operatorDestinationPath(beneficiaryRole: BeneficiaryRole, actorId: string): string {
  if (!roles.includes(beneficiaryRole) || !isIdentityActorId(actorId)) throw new WltReadError(400);
  return wltOperations.getOperatorBeneficiaryDestination.path
    .replace("{beneficiaryRole}", beneficiaryRole)
    .replace("{actorId}", encodeURIComponent(actorId));
}

function settleDestinationResponse(
  status: number,
  value: unknown,
  expected: Readonly<{ actorId: string; beneficiaryRole: BeneficiaryRole; operationId: string; status: DestinationStatus }>,
): BeneficiaryDestinationReceipt {
  if (status === 200) return parseBeneficiaryDestinationReceipt(value, expected);
  const error = captureJsonRecord(value, ["error"])?.error;
  if (status === 409 && error === "DESTINATION_CONFLICT") throw new WltReadError(409, "REJECTED");
  if (status === 503 && error === "DESTINATION_UNCONFIRMED") throw new WltReadError(503, "UNCONFIRMED");
  const common = commonOwnerRejectionCode(status);
  if (common && error === common) throw new WltReadError(status, "REJECTED");
  throw new WltReadError(502);
}

export function readCurrentCaptainSettlementDestination(
  origin: string,
  bearer: string,
  actorId: string,
  signal: AbortSignal,
): Promise<BeneficiaryDestinationReadback> {
  if (!isIdentityActorId(actorId)) throw new WltReadError(400);
  const op = wltOperations.getCurrentCaptainSettlementDestination;
  return readOwner(origin, bearer, op.method, op.path, signal, (v) =>
    parseBeneficiaryDestinationReadback(v, actorId, "captain"),
  );
}

export function readOperatorBeneficiaryDestination(
  origin: string,
  bearer: string,
  beneficiaryRole: BeneficiaryRole,
  actorId: string,
  signal: AbortSignal,
): Promise<BeneficiaryDestinationReadback> {
  const path = operatorDestinationPath(beneficiaryRole, actorId);
  return readOwner(origin, bearer, "GET", path, signal, (v) =>
    parseBeneficiaryDestinationReadback(v, actorId, beneficiaryRole),
  );
}

export function recordOperatorBeneficiaryDestination(
  origin: string,
  bearer: string,
  beneficiaryRole: BeneficiaryRole,
  actorId: string,
  input: BeneficiaryDestinationInput,
  signal: AbortSignal,
): Promise<BeneficiaryDestinationReceipt> {
  const path = operatorDestinationPath(beneficiaryRole, actorId);
  const prepared = prepareBeneficiaryDestinationInput(input);
  const expected = { actorId, beneficiaryRole, operationId: prepared.operationId, status: prepared.status };
  return requestIsolatedAgreementCommand(
    origin,
    bearer,
    path,
    JSON.stringify(prepared),
    signal,
    (status, value) => settleDestinationResponse(status, value, expected),
  );
}

export function createBrowserFinanceBeneficiaryDestination(
  identityOrigin: string,
  wltOrigin: string,
  session: BrowserIdentitySession,
) {
  const access = createBrowserFinancialAccess(identityOrigin, wltOrigin, session, ["operator"]);
  return Object.freeze({
    read(beneficiaryRole: BeneficiaryRole, actorId: string, signal: AbortSignal) {
      const path = operatorDestinationPath(beneficiaryRole, actorId);
      return access.execute("getOperatorBeneficiaryDestination", signal, (grant, lifetime, dispatch) =>
        readBrowserOwner(
          wltOrigin,
          grant,
          "operator",
          path,
          lifetime,
          (v) => parseBeneficiaryDestinationReadback(v, actorId, beneficiaryRole),
          undefined,
          dispatch,
        ),
      );
    },
    record(beneficiaryRole: BeneficiaryRole, actorId: string, input: BeneficiaryDestinationInput, signal: AbortSignal) {
      const path = operatorDestinationPath(beneficiaryRole, actorId);
      const prepared = prepareBeneficiaryDestinationInput(input);
      const expected = { actorId, beneficiaryRole, operationId: prepared.operationId, status: prepared.status };
      return access.execute("recordOperatorBeneficiaryDestination", signal, (grant, lifetime, dispatch) =>
        requestIsolatedAgreementCommand(
          wltOrigin,
          grant,
          path,
          JSON.stringify(prepared),
          lifetime,
          (status, value) => settleDestinationResponse(status, value, expected),
          "operator",
          dispatch,
        ),
      );
    },
  });
}

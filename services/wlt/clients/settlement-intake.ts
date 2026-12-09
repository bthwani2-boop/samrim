import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { parseBeneficiaryDestinationReadback } from "./beneficiary-settlement.ts";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { commonOwnerRejectionCode, readBrowserOwner, readOwner, requestIsolatedAgreementCommand } from "./transport.ts";

const positiveInt64YerMax = 9223372036854775807n;
const positiveYerPattern = /^[1-9][0-9]{0,18}$/;

export type CaptainSettlementIntake = Readonly<{
  intakeId: string;
  operationId: string;
  requestedAmountYer: string;
  currency: "YER";
  destinationId: string | null;
  intakeState: "FINANCE_REVIEW_REQUEST" | "READY_FOR_PAYOUT";
}>;

export type CaptainSettlementIntakeReadback = Readonly<{
  actorId: string;
  intake: CaptainSettlementIntake | null;
}>;

export type CaptainSettlementIntakeInput = Readonly<{
  operationId: string;
  requestedAmountYer: string;
}>;

export type CaptainSettlementIntakeReceipt = Readonly<{
  actorId: string;
  intakeId: string;
  operationId: string;
  requestedAmountYer: string;
  currency: "YER";
  state: "RECORDED" | "REPLAYED";
}>;

function validPositiveYer(value: unknown): value is string {
  return typeof value === "string" && positiveYerPattern.test(value) && BigInt(value) <= positiveInt64YerMax;
}

export function parseCaptainSettlementIntakeReadback(
  value: unknown,
  actorId: string,
): CaptainSettlementIntakeReadback {
  const data = captureJsonRecord(value, ["actorId", "intake"]);
  if (!data || !isIdentityActorId(actorId) || data.actorId !== actorId) throw new WltReadError(502);
  if (data.intake === null) return Object.freeze({ actorId, intake: null });
  const item = captureJsonRecord(data.intake, [
    "intakeId", "operationId", "requestedAmountYer", "currency", "destinationId", "intakeState",
  ]);
  if (
    !item ||
    !fundingIdValid(item.intakeId) ||
    !fundingIdValid(item.operationId) ||
    !validPositiveYer(item.requestedAmountYer) ||
    item.currency !== "YER"
  ) {
    throw new WltReadError(502);
  }
  const dest = item.destinationId;
  if (dest === null) {
    if (item.intakeState !== "FINANCE_REVIEW_REQUEST") throw new WltReadError(502);
  } else if (!fundingIdValid(dest) || item.intakeState !== "READY_FOR_PAYOUT") {
    throw new WltReadError(502);
  }
  return Object.freeze({
    actorId,
    intake: Object.freeze({
      intakeId: item.intakeId,
      operationId: item.operationId,
      requestedAmountYer: item.requestedAmountYer,
      currency: "YER",
      destinationId: dest,
      intakeState: item.intakeState,
    }),
  });
}

export function prepareCaptainSettlementIntakeInput(input: CaptainSettlementIntakeInput): CaptainSettlementIntakeInput {
  if (!fundingIdValid(input.operationId) || !validPositiveYer(input.requestedAmountYer)) {
    throw new WltReadError(400);
  }
  return Object.freeze({ operationId: input.operationId, requestedAmountYer: input.requestedAmountYer });
}

export function parseCaptainSettlementIntakeReceipt(
  value: unknown,
  expected: Readonly<{ actorId: string; operationId: string; requestedAmountYer: string }>,
): CaptainSettlementIntakeReceipt {
  const data = captureJsonRecord(value, [
    "actorId", "intakeId", "operationId", "requestedAmountYer", "currency", "state",
  ]);
  if (
    !data ||
    data.actorId !== expected.actorId ||
    data.intakeId !== expected.operationId ||
    data.operationId !== expected.operationId ||
    data.requestedAmountYer !== expected.requestedAmountYer ||
    data.currency !== "YER" ||
    (data.state !== "RECORDED" && data.state !== "REPLAYED")
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    actorId: expected.actorId,
    intakeId: expected.operationId,
    operationId: expected.operationId,
    requestedAmountYer: expected.requestedAmountYer,
    currency: "YER",
    state: data.state,
  });
}

export function readCurrentCaptainSettlementIntake(
  origin: string,
  bearer: string,
  actorId: string,
  signal: AbortSignal,
): Promise<CaptainSettlementIntakeReadback> {
  if (!isIdentityActorId(actorId)) throw new WltReadError(400);
  const op = wltOperations.getCurrentCaptainSettlementIntake;
  return readOwner(origin, bearer, op.method, op.path, signal, (v) =>
    parseCaptainSettlementIntakeReadback(v, actorId),
  );
}

export function recordCurrentCaptainSettlementIntake(
  origin: string,
  bearer: string,
  actorId: string,
  input: CaptainSettlementIntakeInput,
  signal: AbortSignal,
): Promise<CaptainSettlementIntakeReceipt> {
  if (!isIdentityActorId(actorId)) throw new WltReadError(400);
  const prepared = prepareCaptainSettlementIntakeInput(input);
  const expected = { actorId, operationId: prepared.operationId, requestedAmountYer: prepared.requestedAmountYer };
  const op = wltOperations.recordCurrentCaptainSettlementIntake;
  return requestIsolatedAgreementCommand(
    origin,
    bearer,
    op.path,
    JSON.stringify(prepared),
    signal,
    (status, value) => {
      if (status === 200) return parseCaptainSettlementIntakeReceipt(value, expected);
      const error = captureJsonRecord(value, ["error"])?.error;
      if (status === 409 && error === "INTAKE_CONFLICT") throw new WltReadError(409, "REJECTED");
      if (status === 503 && error === "INTAKE_UNCONFIRMED") throw new WltReadError(503, "UNCONFIRMED");
      const common = commonOwnerRejectionCode(status);
      if (common && error === common) throw new WltReadError(status, "REJECTED");
      throw new WltReadError(502);
    },
  );
}

export function createBrowserCaptainSettlement(
  identityOrigin: string,
  wltOrigin: string,
  session: BrowserIdentitySession,
) {
  const access = createBrowserFinancialAccess(identityOrigin, wltOrigin, session, ["captain"]);
  const actorId = session.actorId;
  return Object.freeze({
    readDestination(signal: AbortSignal) {
      const op = wltOperations.getCurrentCaptainSettlementDestination;
      return access.execute("getCurrentCaptainSettlementDestination", signal, (grant, lifetime, dispatch) =>
        readBrowserOwner(
          wltOrigin,
          grant,
          "captain",
          op.path,
          lifetime,
          (v) => parseBeneficiaryDestinationReadback(v, actorId, "captain"),
          undefined,
          dispatch,
        ),
      );
    },
    readIntake(signal: AbortSignal) {
      const op = wltOperations.getCurrentCaptainSettlementIntake;
      return access.execute("getCurrentCaptainSettlementIntake", signal, (grant, lifetime, dispatch) =>
        readBrowserOwner(
          wltOrigin,
          grant,
          "captain",
          op.path,
          lifetime,
          (v) => parseCaptainSettlementIntakeReadback(v, actorId),
          undefined,
          dispatch,
        ),
      );
    },
    recordIntake(input: CaptainSettlementIntakeInput, signal: AbortSignal) {
      const prepared = prepareCaptainSettlementIntakeInput(input);
      const expected = { actorId, operationId: prepared.operationId, requestedAmountYer: prepared.requestedAmountYer };
      const op = wltOperations.recordCurrentCaptainSettlementIntake;
      return access.execute("recordCurrentCaptainSettlementIntake", signal, (grant, lifetime, dispatch) =>
        requestIsolatedAgreementCommand(
          wltOrigin,
          grant,
          op.path,
          JSON.stringify(prepared),
          lifetime,
          (status, value) => {
            if (status === 200) return parseCaptainSettlementIntakeReceipt(value, expected);
            const error = captureJsonRecord(value, ["error"])?.error;
            if (status === 409 && error === "INTAKE_CONFLICT") throw new WltReadError(409);
            if (status === 503 && error === "INTAKE_UNCONFIRMED") throw new WltReadError(503);
            const common = commonOwnerRejectionCode(status);
            if (common && error === common) throw new WltReadError(status);
            throw new WltReadError(502);
          },
          "captain",
          dispatch,
        ),
      );
    },
  });
}

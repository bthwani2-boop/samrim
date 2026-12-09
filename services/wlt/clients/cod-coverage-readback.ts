import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { aggregateYerValid, fundingIdValid, int64YerValid } from "./financial-domain.ts";

const maxFinancialVersion = 9007199254740991;

export type CaptainCodCoverage = Readonly<{
  actorId: string;
  currency: "YER";
  postedPersonalFundingYer: string;
  activeCodHoldYer: string;
  debitedCodYer: string;
  availableCodCoverYer: string;
}>;

export type CaptainCodHold = Readonly<{
  orderId: string;
  storeId: string;
  relationshipRevision: number;
  orderTotalYer: string;
  cashYer: string;
  currency: "YER";
  state: "HELD" | "RELEASED" | "DEBITED";
}>;

export type CaptainCodHoldReadback = Readonly<{
  actorId: string;
  assignmentId: string;
  hold: CaptainCodHold | null;
}>;

export function parseCaptainCodCoverage(value: unknown): CaptainCodCoverage {
  const fields = captureJsonRecord(value, [
    "actorId",
    "currency",
    "postedPersonalFundingYer",
    "activeCodHoldYer",
    "debitedCodYer",
    "availableCodCoverYer",
  ]);
  if (!fields) throw new WltReadError(502);
  const { actorId, currency, postedPersonalFundingYer, activeCodHoldYer, debitedCodYer, availableCodCoverYer } = fields;
  if (
    !isIdentityActorId(actorId) ||
    currency !== "YER" ||
    !aggregateYerValid(postedPersonalFundingYer) ||
    !aggregateYerValid(activeCodHoldYer) ||
    !aggregateYerValid(debitedCodYer) ||
    !aggregateYerValid(availableCodCoverYer)
  ) {
    throw new WltReadError(502);
  }
  const posted = BigInt(postedPersonalFundingYer);
  const held = BigInt(activeCodHoldYer);
  const debited = BigInt(debitedCodYer);
  const available = BigInt(availableCodCoverYer);
  if (held + debited + available !== posted) throw new WltReadError(502);
  return Object.freeze({
    actorId,
    currency,
    postedPersonalFundingYer,
    activeCodHoldYer,
    debitedCodYer,
    availableCodCoverYer,
  });
}

function holdFrom(value: unknown): CaptainCodHold {
  const fields = captureJsonRecord(value, [
    "orderId",
    "storeId",
    "relationshipRevision",
    "orderTotalYer",
    "cashYer",
    "currency",
    "state",
  ]);
  if (!fields) throw new WltReadError(502);
  const { orderId, storeId, relationshipRevision, orderTotalYer, cashYer, currency, state } = fields;
  if (
    !fundingIdValid(orderId) ||
    !isPublicId(storeId) ||
    typeof relationshipRevision !== "number" ||
    !Number.isSafeInteger(relationshipRevision) ||
    relationshipRevision < 1 ||
    relationshipRevision > maxFinancialVersion ||
    currency !== "YER" ||
    (state !== "HELD" && state !== "RELEASED" && state !== "DEBITED") ||
    !int64YerValid(orderTotalYer, true) ||
    !int64YerValid(cashYer, true)
  ) {
    throw new WltReadError(502);
  }
  if (BigInt(cashYer) > BigInt(orderTotalYer)) throw new WltReadError(502);
  return Object.freeze({
    orderId,
    storeId,
    relationshipRevision,
    orderTotalYer,
    cashYer,
    currency,
    state,
  });
}

export function parseCaptainCodHoldReadback(value: unknown, actorId: string, assignmentId: string): CaptainCodHoldReadback {
  const fields = captureJsonRecord(value, ["actorId", "assignmentId", "hold"]);
  if (
    !fields ||
    !isIdentityActorId(actorId) ||
    !fundingIdValid(assignmentId) ||
    fields.actorId !== actorId ||
    fields.assignmentId !== assignmentId
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    actorId,
    assignmentId,
    hold: fields.hold === null ? null : holdFrom(fields.hold),
  });
}

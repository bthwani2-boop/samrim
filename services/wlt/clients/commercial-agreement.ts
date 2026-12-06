import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { type AgreementTerms, agreementInteger, agreementMember, agreementTermsFrom } from "./agreement-terms.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { readOwner } from "./transport.ts";

const relations = ["MARKETPLACE", "DIRECT"] as const;
const states = ["AWAITING_MERCHANT_CONSENT", "AWAITING_FINANCE_REVIEW", "DECLINED",
  "FINANCE_REJECTED", "REVIEW_APPROVED_PENDING_ACTIVATION"] as const;
type Proposal = AgreementTerms & {
  version: number;
  operationId: string;
  storeRelation: (typeof relations)[number];
  currency: "YER";
  reviewState: (typeof states)[number];
};
export type CommercialAgreementReview = { storeId: string; proposal: Proposal | null };

const proposalFields = [
  "version", "operationId", "storeRelation", "feeModel", "collector", "currency",
  "commissionBasisPoints", "subscriptionAmountYer", "subscriptionPeriodDays",
  "fulfillmentModes", "proposedEffectiveAt", "reviewState",
] as const;

function proposalFrom(value: unknown): Proposal {
  const fields = captureJsonRecord(value, proposalFields);
  if (!fields) throw new WltReadError(502);
  const { version, operationId, storeRelation, currency, reviewState } = fields;
  if (!agreementInteger(version, 1, Number.MAX_SAFE_INTEGER) || !fundingIdValid(operationId) ||
    !agreementMember(storeRelation, relations) || currency !== "YER" ||
    !agreementMember(reviewState, states)) throw new WltReadError(502);
  return { version, operationId, storeRelation, currency, reviewState, ...agreementTermsFrom(fields, "read") };
}

export function parseCommercialAgreementReview(value: unknown, storeId: string): CommercialAgreementReview {
  const data = captureJsonRecord(value, ["storeId", "proposal"]);
  if (!data || !isPublicId(storeId) || data.storeId !== storeId) throw new WltReadError(502);
  return { storeId, proposal: data.proposal === null ? null : proposalFrom(data.proposal) };
}

type AgreementOperation =
  typeof wltOperations.getOperatorCommercialAgreementReview |
  typeof wltOperations.getOwnedMerchantCommercialAgreementReview;

async function readAgreement(operation: AgreementOperation, origin: string, bearer: string,
  storeId: string, signal: AbortSignal): Promise<CommercialAgreementReview> {
  if (!isPublicId(storeId)) throw new WltReadError(400);
  const value = await readOwner(origin, bearer, operation.method, operation.path.replace("{storeID}", storeId), signal);
  return parseCommercialAgreementReview(value, storeId);
}

export function readOperatorCommercialAgreementReview(origin: string, bearer: string,
  storeId: string, signal: AbortSignal): Promise<CommercialAgreementReview> {
  return readAgreement(wltOperations.getOperatorCommercialAgreementReview, origin, bearer, storeId, signal);
}

export function readOwnedMerchantCommercialAgreementReview(origin: string, bearer: string,
  storeId: string, signal: AbortSignal): Promise<CommercialAgreementReview> {
  return readAgreement(wltOperations.getOwnedMerchantCommercialAgreementReview, origin, bearer, storeId, signal);
}

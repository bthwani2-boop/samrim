import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { type AgreementTerms, agreementInteger, agreementMember, agreementTermsFrom } from "./agreement-terms.ts";
import type { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { readBrowserOwner, readOwner } from "./transport.ts";

const relations = ["MARKETPLACE", "DIRECT"] as const;
const states = ["AWAITING_MERCHANT_CONSENT", "AWAITING_FINANCE_REVIEW", "DECLINED",
  "FINANCE_REJECTED", "REVIEW_APPROVED_PENDING_ACTIVATION"] as const;
type Proposal = AgreementTerms & Readonly<{
  version: number;
  operationId: string;
  storeRelation: (typeof relations)[number];
  currency: "YER";
  reviewState: (typeof states)[number];
}>;
export type CommercialAgreementReview = Readonly<{ storeId: string; proposal: Proposal | null }>;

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
  return Object.freeze({ version, operationId, storeRelation, currency, reviewState, ...agreementTermsFrom(fields, "read") });
}

export function parseCommercialAgreementReview(value: unknown, storeId: string): CommercialAgreementReview {
  const data = captureJsonRecord(value, ["storeId", "proposal"]);
  if (!data || !isPublicId(storeId) || data.storeId !== storeId) throw new WltReadError(502);
  return Object.freeze({ storeId, proposal: data.proposal === null ? null : proposalFrom(data.proposal) });
}

type AgreementOperation = "getOperatorCommercialAgreementReview" | "getOwnedMerchantCommercialAgreementReview";
type NativeConnection = { origin: string; bearer: string };
type BrowserConnection = {
  origin: string;
  role: "merchant" | "operator";
  execute: ReturnType<typeof createBrowserFinancialAccess>["execute"];
};

// One operation-bound Store admission and response projection, independent
// of the platform credential. Browser settlement retains the original expiry.
export function readAgreement(operation: AgreementOperation, connection: NativeConnection,
  storeId: string, signal: AbortSignal): Promise<CommercialAgreementReview>;
export function readAgreement(operation: AgreementOperation, connection: BrowserConnection,
  storeId: string, signal: AbortSignal): Promise<{ value: CommercialAgreementReview; expiresAt: number }>;
export async function readAgreement(operation: AgreementOperation, connection: NativeConnection | BrowserConnection,
  storeId: string, signal: AbortSignal) {
  if (!isPublicId(storeId)) throw new WltReadError(400);
  const { method, path: template } = wltOperations[operation];
  const path = template.replace("{storeID}", storeId);
  if ("bearer" in connection) {
    return readOwner(connection.origin, connection.bearer, method, path, signal, value => parseCommercialAgreementReview(value, storeId));
  }
  return connection.execute(operation, signal, (grant, lifetime, dispatch) =>
    readBrowserOwner(connection.origin, grant, connection.role, path, lifetime, value => parseCommercialAgreementReview(value, storeId), undefined, dispatch));
}

export function readOperatorCommercialAgreementReview(origin: string, bearer: string,
  storeId: string, signal: AbortSignal): Promise<CommercialAgreementReview> {
  return readAgreement("getOperatorCommercialAgreementReview", { origin, bearer }, storeId, signal);
}

export function readOwnedMerchantCommercialAgreementReview(origin: string, bearer: string,
  storeId: string, signal: AbortSignal): Promise<CommercialAgreementReview> {
  return readAgreement("getOwnedMerchantCommercialAgreementReview", { origin, bearer }, storeId, signal);
}

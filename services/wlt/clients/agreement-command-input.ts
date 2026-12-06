import { captureJsonRecord } from "@bthwani/http-json";
import { type AgreementCollector, agreementInteger, agreementMember, agreementTermsFrom, type FulfillmentMode } from "./agreement-terms.ts";
import { WltDecisionError, WltProposalError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";

export type MerchantDecision = "ACCEPTED" | "DECLINED";
export type FinanceDecision = "FINANCE_APPROVED" | "FINANCE_REJECTED";
export type Decision = MerchantDecision | FinanceDecision;

export type AgreementDecisionInput<D extends Decision = Decision> = Readonly<{
  version: number;
  proposalOperationId: string;
  operationId: string;
  decision: D;
  reason: string;
}>;

export type AgreementProposalInput = Readonly<{
  expectedVersion: number;
  operationId: string;
  collector: AgreementCollector;
  fulfillmentModes: readonly FulfillmentMode[];
  proposedEffectiveAt: string;
  reason: string;
} & (
  { feeModel: "COMMISSION"; commissionBasisPoints: number; subscriptionAmountYer?: null; subscriptionPeriodDays?: null } |
  { feeModel: "SUBSCRIPTION"; commissionBasisPoints?: null; subscriptionAmountYer: string; subscriptionPeriodDays: number }
)>;

function validReason(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Array.from(value).length <= 300 &&
    !/^\p{White_Space}|\p{White_Space}$|[\p{Cc}\p{Cs}]/u.test(value);
}

const decisionFields = ["version", "proposalOperationId", "decision", "reason"] as const;

function admitDecisionTerms<D extends Decision>(fields: Record<string, unknown>, choices: readonly D[]): Omit<AgreementDecisionInput<D>, "operationId"> {
  const { version, proposalOperationId, decision, reason } = fields;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 ||
      !fundingIdValid(proposalOperationId) || !agreementMember(decision, choices) || !validReason(reason)) {
    throw new WltDecisionError("NOT_SENT", 400);
  }
  return Object.freeze({ version, proposalOperationId, decision, reason });
}

export function admitDecision<D extends Decision>(input: unknown, choices: readonly D[]): AgreementDecisionInput<D> {
  try {
    const fields = captureJsonRecord(input, [...decisionFields, "operationId"]);
    if (!fields) throw new WltDecisionError("NOT_SENT", 400);
    const terms = admitDecisionTerms(fields, choices);
    const { operationId } = fields;
    if (!fundingIdValid(operationId)) throw new WltDecisionError("NOT_SENT", 400);
    return Object.freeze({ ...terms, operationId });
  } catch {
    throw new WltDecisionError("NOT_SENT", 400);
  }
}

// Freeze the admitted decision before asynchronous recovery can compute its
// fingerprint or resolve the operation ID of an interrupted command.
export function prepareMerchantAgreementDecisionDraft(input: unknown): Omit<AgreementDecisionInput<MerchantDecision>, "operationId"> {
  try {
    const fields = captureJsonRecord(input, decisionFields);
    if (!fields) throw new WltDecisionError("NOT_SENT", 400);
    return admitDecisionTerms(fields, ["ACCEPTED", "DECLINED"]);
  } catch {
    throw new WltDecisionError("NOT_SENT", 400);
  }
}

export function prepareMerchantAgreementDecision(input: unknown): AgreementDecisionInput<MerchantDecision> {
  return admitDecision(input, ["ACCEPTED", "DECLINED"]);
}

export function prepareFinanceAgreementProposal(input: unknown): AgreementProposalInput {
  try {
    const fields = captureJsonRecord(
      input,
      ["expectedVersion", "operationId", "feeModel", "collector", "fulfillmentModes", "proposedEffectiveAt", "reason"],
      ["commissionBasisPoints", "subscriptionAmountYer", "subscriptionPeriodDays"],
    );
    if (!fields) throw new WltProposalError("NOT_SENT", 400);
    const { expectedVersion, operationId, reason } = fields;
    if (!agreementInteger(expectedVersion, 0, Number.MAX_SAFE_INTEGER - 1) ||
      !fundingIdValid(operationId) || !validReason(reason)) throw new WltProposalError("NOT_SENT", 400);
    const terms = agreementTermsFrom(fields, "proposal");
    const common = {
      expectedVersion, operationId, collector: terms.collector,
      fulfillmentModes: Object.freeze(terms.fulfillmentModes),
      proposedEffectiveAt: terms.proposedEffectiveAt, reason,
    };
    if (terms.feeModel === "COMMISSION") {
      return Object.freeze({ ...common, feeModel: terms.feeModel, commissionBasisPoints: terms.commissionBasisPoints });
    }
    return Object.freeze({ ...common, feeModel: terms.feeModel, subscriptionAmountYer: terms.subscriptionAmountYer,
      subscriptionPeriodDays: terms.subscriptionPeriodDays });
  } catch {
    throw new WltProposalError("NOT_SENT", 400);
  }
}

export function prepareFinanceAgreementDecision(input: unknown): AgreementDecisionInput<"FINANCE_APPROVED" | "FINANCE_REJECTED"> {
  return admitDecision(input, ["FINANCE_APPROVED", "FINANCE_REJECTED"]);
}

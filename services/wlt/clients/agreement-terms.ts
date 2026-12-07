import { captureJsonArray } from "@bthwani/http-json";
import { WltReadError } from "./errors.ts";
import { int64YerValid, postgresFinancialInstant } from "./financial-domain.ts";

const collectors = ["PLATFORM_MANAGED", "STORE_MANAGED"] as const;
const modes = ["BTHWANI_CAPTAIN", "PARTNER_CAPTAIN", "CUSTOMER_PICKUP"] as const;
export type FulfillmentMode = (typeof modes)[number];
export type AgreementCollector = (typeof collectors)[number];

export type AgreementTerms = Readonly<{
  collector: AgreementCollector;
  fulfillmentModes: readonly FulfillmentMode[];
  proposedEffectiveAt: string;
} & (
  { feeModel: "COMMISSION"; commissionBasisPoints: number; subscriptionAmountYer: null; subscriptionPeriodDays: null } |
  { feeModel: "SUBSCRIPTION"; commissionBasisPoints: null; subscriptionAmountYer: string; subscriptionPeriodDays: number }
)>;

export function agreementMember<T extends string>(value: unknown, list: readonly T[]): value is T {
  return typeof value === "string" && list.some(item => item === value);
}

export function agreementInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

// One financial terms domain. The caller has already detached and admitted
// the exact record fields; only the command schema permits absent inactive
// fee fields and offset timestamps. Preserve the original accepted instant.
export function agreementTermsFrom(fields: Record<string, unknown>, profile: "read" | "proposal"): AgreementTerms {
  const { feeModel, collector, commissionBasisPoints, subscriptionAmountYer, subscriptionPeriodDays,
    fulfillmentModes, proposedEffectiveAt } = fields;
  if (!agreementMember(collector, collectors) || typeof proposedEffectiveAt !== "string" ||
    postgresFinancialInstant(proposedEffectiveAt, profile) === null) throw new WltReadError(502);
  const admittedModes: FulfillmentMode[] = [];
  const submittedModes = captureJsonArray(fulfillmentModes, modes.length, 1);
  if (!submittedModes) throw new WltReadError(502);
  for (const mode of submittedModes) {
    if (!agreementMember(mode, modes) || admittedModes.includes(mode)) throw new WltReadError(502);
    admittedModes.push(mode);
  }
  const common = { collector, fulfillmentModes: Object.freeze(admittedModes), proposedEffectiveAt };
  const inactive = (value: unknown) => value === null || (profile === "proposal" && value === undefined);
  if (feeModel === "COMMISSION" && agreementInteger(commissionBasisPoints, 0, 10000) &&
    inactive(subscriptionAmountYer) && inactive(subscriptionPeriodDays)) {
    return Object.freeze({ ...common, feeModel, commissionBasisPoints, subscriptionAmountYer: null, subscriptionPeriodDays: null });
  }
  if (feeModel === "SUBSCRIPTION" && inactive(commissionBasisPoints) &&
    int64YerValid(subscriptionAmountYer, true) && agreementInteger(subscriptionPeriodDays, 1, 2147483647)) {
    return Object.freeze({ ...common, feeModel, commissionBasisPoints: null, subscriptionAmountYer, subscriptionPeriodDays });
  }
  throw new WltReadError(502);
}

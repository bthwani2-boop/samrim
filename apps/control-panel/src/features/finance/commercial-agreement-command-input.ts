import { prepareFinanceAgreementDecision, prepareFinanceAgreementProposal } from "@bthwani/wlt";

export type AgreementCommandScope = Readonly<{
  actorId: string;
  storeId: string;
  version: number;
} & ({ kind: "proposals" } | { kind: "decisions"; proposalOperationId: string })>;

function text(data: FormData, name: string) {
  return String(data.get(name) ?? "").trim().replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
}

export function prepareAgreementCommand(scope: AgreementCommandScope, data: FormData, operationId: string) {
  const reason = String(data.get("reason") ?? "").trim();
  if (scope.kind === "decisions") {
    return prepareFinanceAgreementDecision({ version: scope.version, proposalOperationId: scope.proposalOperationId,
      operationId, decision: data.get("decision"), reason });
  }
  const date = text(data, "effectiveAt");
  const common = { expectedVersion: scope.version, operationId, collector: data.get("collector"),
    fulfillmentModes: data.getAll("modes"), proposedEffectiveAt: `${date}:00Z`, reason };
  if (data.get("feeModel") === "COMMISSION") {
    const percent = /^(\d{1,3})(?:[.٫](\d{1,2}))?$/u.exec(text(data, "commission"));
    return prepareFinanceAgreementProposal({ ...common, feeModel: "COMMISSION",
      commissionBasisPoints: percent ? Number(percent[1]) * 100 + Number((percent[2] ?? "").padEnd(2, "0")) : NaN });
  }
  const days = text(data, "days");
  return prepareFinanceAgreementProposal({ ...common, feeModel: data.get("feeModel"),
    subscriptionAmountYer: text(data, "amount"), subscriptionPeriodDays: /^[0-9]+$/u.test(days) ? Number(days) : NaN });
}

type PreparedAgreement = ReturnType<typeof prepareAgreementCommand>;

// The persisted v1 recovery identity must not depend on the insertion order
// of SDK result properties. Explicitly preserve the published byte format.
// The second decision format is read-compatible with the published SDK's
// intervening field order; new records always use the original v1 format.
export function agreementFingerprintInputs(preview: PreparedAgreement): readonly string[] {
  if ("decision" in preview) {
    return [
      JSON.stringify(preview, ["version", "proposalOperationId", "operationId", "decision", "reason"]),
      JSON.stringify(preview, ["version", "proposalOperationId", "decision", "reason", "operationId"]),
    ];
  }
  return [JSON.stringify(preview, ["expectedVersion", "operationId", "collector", "fulfillmentModes",
    "proposedEffectiveAt", "reason", "feeModel", "commissionBasisPoints", "subscriptionAmountYer", "subscriptionPeriodDays"])];
}

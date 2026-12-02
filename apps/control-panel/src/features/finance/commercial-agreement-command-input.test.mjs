import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareAgreementCommand } from "./commercial-agreement-command-input.ts";

const scope = { actorId: "operator-finance-a", storeId: "store-a", kind: "proposals", version: 0 };
const operation = "proposal-attempt-0001";
function terms(fee) {
  const form = new FormData();
  form.set("feeModel", fee);
  form.set("collector", "STORE_MANAGED");
  form.append("modes", "CUSTOMER_PICKUP");
  form.set("effectiveAt", "2026-12-05T15:20");
  form.set("reason", "شروط جديدة للمتجر");
  return form;
}

test("finance proposal converts localized percentage text into exact basis points", () => {
  const form = terms("COMMISSION");
  form.set("commission", "١٢٫٠٥");
  assert.deepEqual(prepareAgreementCommand(scope, form, operation), {
    feeModel: "COMMISSION", expectedVersion: 0, operationId: operation,
    collector: "STORE_MANAGED", fulfillmentModes: ["CUSTOMER_PICKUP"],
    proposedEffectiveAt: "2026-12-05T15:20:00Z", reason: "شروط جديدة للمتجر", commissionBasisPoints: 1205,
  });
  for (const invalid of ["100.01", "1.001", "", "1e2"]) {
    form.set("commission", invalid);
    assert.throws(() => prepareAgreementCommand(scope, form, operation), { outcome: "NOT_SENT" });
  }
});

test("subscription uses exact whole YER text and integer calendar periods", () => {
  const form = terms("SUBSCRIPTION");
  form.set("amount", "٩٢٢٣٣٧٢٠٣٦٨٥٤٧٧٥٨٠٧");
  form.set("days", "٣٠");
  const command = prepareAgreementCommand({ ...scope, version: 19 }, form, operation);
  assert.equal(command.expectedVersion, 19);
  assert.equal(command.subscriptionAmountYer, "9223372036854775807");
  assert.equal(command.subscriptionPeriodDays, 30);
  form.set("days", "3e1");
  assert.throws(() => prepareAgreementCommand(scope, form, operation), { outcome: "NOT_SENT" });
});

test("finance decision uses the displayed proposal identity and rejects Merchant decisions", () => {
  const form = new FormData();
  form.set("version", "27");
  form.set("operationId", "caller-ignored");
  form.set("decision", "FINANCE_APPROVED");
  form.set("reason", "تمت مراجعة الشروط");
  const review = { ...scope, kind: "decisions", version: 7, proposalOperationId: "proposal-view-0007" };
  assert.deepEqual(prepareAgreementCommand(review, form, operation), {
    decision: "FINANCE_APPROVED", reason: "تمت مراجعة الشروط", proposalOperationId: "proposal-view-0007",
    version: 7, operationId: operation,
  });
  form.set("decision", "ACCEPTED");
  assert.throws(() => prepareAgreementCommand(review, form, operation), { outcome: "NOT_SENT" });
});

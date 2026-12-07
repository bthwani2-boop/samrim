import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { claimAgreementRecovery } from "@bthwani/wlt";
import { agreementFingerprintInputs, prepareAgreementCommand } from "./commercial-agreement-command-input.ts";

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

test("finance form admits whole percentages and refuses missing required terms", () => {
  const form = terms("COMMISSION");
  form.set("commission", "12");
  assert.equal(prepareAgreementCommand(scope, form, operation).commissionBasisPoints, 1200);
  for (const field of ["commission", "reason", "effectiveAt", "collector", "modes", "feeModel"]) {
    const missing = terms("COMMISSION");
    missing.set("commission", "12");
    missing.delete(field);
    assert.throws(() => prepareAgreementCommand(scope, missing, operation), { outcome: "NOT_SENT" });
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

test("finance recovery fingerprint preserves the published v1 decision field order", async () => {
  const form = new FormData();
  form.set("decision", "FINANCE_APPROVED");
  form.set("reason", "reviewed exact terms");
  const review = { ...scope, kind: "decisions", version: 7, proposalOperationId: "proposal-view-0007" };
  const preview = prepareAgreementCommand(review, form, "proposal-input");
  const persistedV1 = '{"version":7,"proposalOperationId":"proposal-view-0007","operationId":"proposal-input","decision":"FINANCE_APPROVED","reason":"reviewed exact terms"}';
  const interimV1 = '{"version":7,"proposalOperationId":"proposal-view-0007","decision":"FINANCE_APPROVED","reason":"reviewed exact terms","operationId":"proposal-input"}';
  assert.deepEqual(agreementFingerprintInputs(preview), [persistedV1, interimV1]);
  const digest = text => createHash("sha256").update(text).digest("hex");
  const fingerprints = agreementFingerprintInputs(preview).map(digest);
  const original = "6408a285-10ac-4657-be4f-000000000001";
  const create = () => assert.fail("existing recovery must never allocate a new operation ID");
  for (const text of [persistedV1, interimV1]) {
    const saved = `${digest(text)}:${original}`;
    assert.deepEqual(await claimAgreementRecovery(fingerprints, create,
      async () => saved, async () => assert.fail("rewrote historical generation"), () => true), { outcome: "CONFIRMED", operationId: original });
    form.set("reason", "different terms");
    const changed = agreementFingerprintInputs(prepareAgreementCommand(review, form, "proposal-input")).map(digest);
    assert.deepEqual(await claimAgreementRecovery(changed, create,
      async () => saved, async () => assert.fail("replaced generation"), () => true), { outcome: "UNCONFIRMED" });
    form.set("reason", "reviewed exact terms");
  }
  for (const malformed of ["", "invalid", `${fingerprints[0]}:------------------------------------`]) {
    assert.deepEqual(await claimAgreementRecovery(fingerprints, create,
      async () => malformed, async () => assert.fail("wrote malformed generation"), () => true), { outcome: "UNCONFIRMED" });
  }
  let stored = null;
  assert.deepEqual(await claimAgreementRecovery(fingerprints, () => original,
    async () => stored, async value => { stored = value; }, () => true), { outcome: "CONFIRMED", operationId: original });
  assert.equal(stored, `${digest(persistedV1)}:${original}`);
});

test("proposal recovery preserves both published fee-model byte formats", () => {
  for (const model of ["COMMISSION", "SUBSCRIPTION"]) {
    const form = terms(model);
    form.set("commission", "12.05");
    form.set("amount", "9223372036854775807");
    form.set("days", "30");
    const preview = prepareAgreementCommand(scope, form, "proposal-input");
    const persisted = '{"expectedVersion":0,"operationId":"proposal-input","collector":"STORE_MANAGED","fulfillmentModes":["CUSTOMER_PICKUP"],"proposedEffectiveAt":"2026-12-05T15:20:00Z","reason":"شروط جديدة للمتجر","feeModel":"' + model + '"' +
      (model === "COMMISSION" ? ',"commissionBasisPoints":1205}' : ',"subscriptionAmountYer":"9223372036854775807","subscriptionPeriodDays":30}');
    assert.deepEqual(agreementFingerprintInputs(preview), [persisted]);
    const reversed = Object.fromEntries(Object.entries(preview).reverse());
    assert.deepEqual(agreementFingerprintInputs(reversed), [persisted]);
  }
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

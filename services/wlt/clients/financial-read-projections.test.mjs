import assert from "node:assert/strict";
import { test } from "node:test";
import { wltOperations } from "./generated/wlt-operations.ts";
import {
  parseBeneficiaryDestinationReadback,
  parseCaptainCodCoverage,
  parseCaptainCodHoldReadback,
  parseCaptainPersonalFundingBalance,
  parseCaptainSettlementIntakeReadback,
  parseCommercialAgreementReview,
  parseCustomerManualWithdrawalReadback,
  parseCustomerOrderPaymentReadback,
  parseCustomerWalletBalance,
  parseFundingHistory,
  parseOrderRefundCompensationsReadback,
  parseStoreCommissionReceivablesSummary,
} from "./index.ts";

// Cross-domain read projection proof belongs to the client boundary, not the
// checkout-specific allocation suite. Distinct owner parsers keep their
// domain-specific tests; these cases cover their shared JSON and ownership
// invariants and account for every generated financial read.
const actorId = "wallet-one";
const checkoutId = "checkout-0001";
const assignmentId = "assign-0001";
const storeId = "store-a";
const currency = "YER";
const allocation = {
  storeId, method: "MIXED", totalYer: "9007199254740993",
  walletYer: "9007199254740992", cashYer: "1", currency, state: "ALLOCATED",
};
const hold = {
  orderId: "order-0001", storeId, relationshipRevision: 3,
  orderTotalYer: "999", cashYer: "300", currency, state: "HELD",
};
const proposal = {
  version: 1, operationId: "proposal-001", storeRelation: "DIRECT", currency,
  reviewState: "AWAITING_MERCHANT_CONSENT", feeModel: "COMMISSION", collector: "PLATFORM_MANAGED",
  commissionBasisPoints: 100, subscriptionAmountYer: null, subscriptionPeriodDays: null,
  fulfillmentModes: ["BTHWANI_CAPTAIN"], proposedEffectiveAt: "2026-11-27T00:00:00Z",
};
const cases = [
  {
    operations: ["getCurrentCustomerWalletBalance"],
    parse: parseCustomerWalletBalance,
    values: [{ actorId, currency, balanceYer: "100", availableYer: "90" }],
  },
  {
    operations: ["getCurrentCaptainPersonalFundingBalance"],
    parse: parseCaptainPersonalFundingBalance,
    values: [{ actorId, currency, postedPersonalFundingYer: "100" }],
  },
  {
    operations: ["listCurrentCustomerWalletTransactions", "listCurrentCaptainPersonalFundingTransactions"],
    parse: parseFundingHistory,
    values: [{ actorId, currency, items: [{ fundingId: "funding-001", amountYer: "100", postedAt: "2026-11-27T00:00:00Z" }],
      hasMore: false, nextCursor: null }],
    nested: [["items", 0]],
  },
  {
    operations: ["getCurrentCustomerOrderPaymentAllocation"],
    parse: value => parseCustomerOrderPaymentReadback(value, actorId, checkoutId),
    values: [{ actorId, checkoutId, allocation }, { actorId, checkoutId, allocation: null }],
    nested: [["allocation"]],
  },
  {
    operations: ["getCurrentCaptainCodCoverage"],
    parse: parseCaptainCodCoverage,
    values: [{ actorId, currency, postedPersonalFundingYer: "1000", activeCodHoldYer: "300",
      debitedCodYer: "200", availableCodCoverYer: "500" }],
  },
  {
    operations: ["getCurrentCaptainCodHold"],
    parse: value => parseCaptainCodHoldReadback(value, actorId, assignmentId),
    values: [{ actorId, assignmentId, hold }, { actorId, assignmentId, hold: null }],
    nested: [["hold"]],
  },
  {
    operations: ["getOperatorCommercialAgreementReview", "getOwnedMerchantCommercialAgreementReview"],
    parse: value => parseCommercialAgreementReview(value, storeId),
    values: [{ storeId, proposal }, { storeId, proposal: null }],
    nested: [["proposal"]],
  },
  {
    operations: ["getOperatorStoreCommissionReceivables", "getOwnedMerchantStoreCommissionReceivables"],
    parse: value => parseStoreCommissionReceivablesSummary(value, storeId),
    values: [{ storeId, currency, totalAccruedYer: "5000", totalClearedYer: "2000", outstandingYer: "3000", receivableCount: 2, remittanceCount: 1 }],
  },
  {
    operations: ["getCurrentCaptainSettlementDestination", "getOperatorBeneficiaryDestination"],
    parse: value => parseBeneficiaryDestinationReadback(value, actorId, "captain"),
    values: [
      { actorId, beneficiaryRole: "captain", destination: { destinationId: "dest-0001", providerId: "jawali", identifierType: "PHONE", receivingIdentifier: "777123456", officialName: "أحمد علي", status: "VERIFIED" } },
      { actorId, beneficiaryRole: "captain", destination: null },
    ],
    nested: [["destination"]],
  },
  {
    operations: ["getCurrentCaptainSettlementIntake"],
    parse: value => parseCaptainSettlementIntakeReadback(value, actorId),
    values: [
      { actorId, intake: { intakeId: "intake-0001", operationId: "intake-0001", requestedAmountYer: "5000", currency, destinationId: "dest-0001", intakeState: "READY_FOR_PAYOUT" } },
      { actorId, intake: null },
    ],
    nested: [["intake"]],
  },
  {
    operations: ["getOperatorCustomerManualWithdrawal"],
    parse: value => parseCustomerManualWithdrawalReadback(value, "wd-00000001"),
    values: [
      { withdrawalId: "wd-00000001", withdrawal: { withdrawalId: "wd-00000001", customerActorId: actorId, amountYer: "1500", currency, currentStage: "REQUESTED", statementReference: null } },
      { withdrawalId: "wd-00000001", withdrawal: null },
    ],
    nested: [["withdrawal"]],
  },
  {
    operations: ["listOperatorOrderRefundCompensations"],
    parse: value => parseOrderRefundCompensationsReadback(value, "order-0001"),
    values: [
      { orderId: "order-0001", items: [{ adjustmentId: "adj-00000001", orderId: "order-0001", orderLineId: "line-0001", customerActorId: actorId, originalLineAmountYer: "1000", compensatedAmountYer: "800", currency }] },
    ],
    nested: [["items", 0]],
  },
];

function at(value, path) {
  return path.reduce((node, key) => node[key], value);
}

function assertRejectedShapes(parse, value, path) {
  const original = at(value, path);
  if (original === null) return;
  const alter = change => {
    const input = structuredClone(value);
    change(at(input, path));
    assert.throws(() => parse(input), { status: 502 }, path.join(".") || "root");
  };
  alter(node => { node.unrelated = true; });
  for (const key of Object.keys(original)) {
    alter(node => { delete node[key]; });
    alter(node => {
      const field = node[key];
      delete node[key];
      Object.setPrototypeOf(node, { [key]: field });
      node.unrelated = true;
    });
    alter(node => {
      const field = node[key];
      delete node[key];
      Object.setPrototypeOf(node, { [key]: field });
    });
    alter(node => { Object.defineProperty(node, key, { enumerable: false }); });
    let reads = 0;
    alter(node => {
      Object.defineProperty(node, key, { enumerable: true, get() { reads++; return original[key]; } });
    });
    assert.equal(reads, 0, "an accessor cannot supply owner evidence");
  }
}

function assertDetachedAndFrozen(input, output) {
  if (input === null || typeof input !== "object") return;
  assert.notEqual(input, output);
  assert.ok(Object.isFrozen(output));
  for (const key of Object.keys(input)) assertDetachedAndFrozen(input[key], output[key]);
  if (Array.isArray(input)) {
    assert.throws(() => { output.push(null); }, TypeError);
    input.push(null);
  } else {
    const key = Object.keys(input)[0];
    assert.throws(() => { output[key] = null; }, TypeError);
    input[key] = null;
  }
}

test("every generated WLT financial read has an exact owner projection proof", async t => {
  const expected = Object.entries(wltOperations).filter(([name, value]) =>
    name !== "getWltDevelopmentHealth" && value.method === "GET").map(([name]) => name).sort();
  assert.deepEqual(cases.flatMap(entry => entry.operations).sort(), expected);
  for (const { operations, parse, values, nested = [] } of cases) {
    await t.test(operations.join(" / "), () => {
      for (const value of values) {
        assert.deepEqual(parse(value), value);
        for (const path of [[], ...nested]) assertRejectedShapes(parse, value, path);
        const input = structuredClone(value);
        const output = parse(input);
        assertDetachedAndFrozen(input, output);
        assert.deepEqual(output, value, "caller mutations must not alter admitted evidence");
      }
    });
  }
});

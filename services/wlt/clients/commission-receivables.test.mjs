import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCommissionRemittanceReceipt,
  parseStoreCommissionReceivablesSummary,
  prepareCommissionRemittanceInput,
} from "./commission-receivables.ts";
import { WltReadError } from "./errors.ts";

test("parseStoreCommissionReceivablesSummary validates exact BigInt conservation and schema", () => {
  const valid = {
    storeId: "store-a",
    currency: "YER",
    totalAccruedYer: "10000000000000000000000",
    totalClearedYer: "4000000000000000000000",
    outstandingYer: "6000000000000000000000",
    receivableCount: 4,
    remittanceCount: 2,
  };
  const parsed = parseStoreCommissionReceivablesSummary(valid, "store-a");
  assert.deepEqual(parsed, valid);
  assert.equal(Object.isFrozen(parsed), true);

  assert.throws(() => parseStoreCommissionReceivablesSummary(valid, "store-b"), WltReadError);
  assert.throws(
    () => parseStoreCommissionReceivablesSummary({ ...valid, outstandingYer: "5999999999999999999999" }, "store-a"),
    WltReadError,
  );
  assert.throws(
    () => parseStoreCommissionReceivablesSummary({ ...valid, currency: "USD" }, "store-a"),
    WltReadError,
  );
  assert.throws(
    () => parseStoreCommissionReceivablesSummary({ ...valid, receivableCount: -1 }, "store-a"),
    WltReadError,
  );
  assert.throws(
    () => parseStoreCommissionReceivablesSummary({ ...valid, extra: 1 }, "store-a"),
    WltReadError,
  );
});

test("prepareCommissionRemittanceInput and parseCommissionRemittanceReceipt enforce exact domain", () => {
  const prepared = prepareCommissionRemittanceInput({
    operationId: "remit-op-0001",
    clearanceKind: "VERIFIED_REMITTANCE",
    amountYer: "600",
    evidenceReference: " BANK-REF-001 ",
    reason: " Verified receipt ",
  });
  assert.equal(prepared.evidenceReference, "BANK-REF-001");
  assert.equal(prepared.reason, "Verified receipt");

  assert.throws(() => prepareCommissionRemittanceInput({ ...prepared, amountYer: "0" }), WltReadError);
  assert.throws(() => prepareCommissionRemittanceInput({ ...prepared, evidenceReference: "abc" }), WltReadError);
  assert.throws(() => prepareCommissionRemittanceInput({ ...prepared, reason: "" }), WltReadError);

  const expected = {
    storeId: "store-a",
    operationId: "remit-op-0001",
    clearanceKind: "VERIFIED_REMITTANCE",
    amountYer: "600",
    evidenceReference: "BANK-REF-001",
  };
  const receipt = parseCommissionRemittanceReceipt({ ...expected, currency: "YER", state: "RECORDED" }, expected);
  assert.equal(receipt.state, "RECORDED");
  assert.throws(() => parseCommissionRemittanceReceipt({ ...expected, currency: "YER", state: "UNKNOWN" }, expected), WltReadError);
  assert.throws(() => parseCommissionRemittanceReceipt({ ...expected, amountYer: "599", currency: "YER", state: "RECORDED" }, expected), WltReadError);
});

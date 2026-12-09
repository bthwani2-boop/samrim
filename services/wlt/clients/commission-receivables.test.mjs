import assert from "node:assert/strict";
import test from "node:test";
import { parseStoreCommissionReceivablesSummary } from "./commission-receivables.ts";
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

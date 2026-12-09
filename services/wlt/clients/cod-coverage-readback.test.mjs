import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCaptainCodCoverage, parseCaptainCodHoldReadback } from "./cod-coverage-readback.ts";

test("parseCaptainCodCoverage enforces exact whole-YER conservation and schema", () => {
  const valid = {
    actorId: "captain-1",
    currency: "YER",
    postedPersonalFundingYer: "1000",
    activeCodHoldYer: "300",
    debitedCodYer: "200",
    availableCodCoverYer: "500",
  };
  assert.deepEqual(parseCaptainCodCoverage(valid), valid);
  assert.deepEqual(
    parseCaptainCodCoverage({
      actorId: "captain-1",
      currency: "YER",
      postedPersonalFundingYer: "99999999999999999999999999999999999999",
      activeCodHoldYer: "33333333333333333333333333333333333333",
      debitedCodYer: "33333333333333333333333333333333333333",
      availableCodCoverYer: "33333333333333333333333333333333333333",
    }).availableCodCoverYer,
    "33333333333333333333333333333333333333",
  );
  assert.throws(() => parseCaptainCodCoverage({ ...valid, availableCodCoverYer: "501" }), { status: 502 });
  assert.throws(() => parseCaptainCodCoverage({ ...valid, currency: "USD" }), { status: 502 });
  assert.throws(() => parseCaptainCodCoverage({ ...valid, extra: true }), { status: 502 });
});

test("parseCaptainCodHoldReadback validates absent, held, released, debited and rejects mismatches", () => {
  const absent = { actorId: "captain-1", assignmentId: "assign-0001", hold: null };
  assert.deepEqual(parseCaptainCodHoldReadback(absent, "captain-1", "assign-0001"), absent);
  for (const state of ["HELD", "RELEASED", "DEBITED"]) {
    const present = {
      actorId: "captain-1",
      assignmentId: "assign-0001",
      hold: {
        orderId: "order-0001",
        storeId: "store-a",
        relationshipRevision: 3,
        orderTotalYer: "999",
        cashYer: "300",
        currency: "YER",
        state,
      },
    };
    assert.deepEqual(parseCaptainCodHoldReadback(present, "captain-1", "assign-0001"), present);
  }
  assert.throws(() => parseCaptainCodHoldReadback(absent, "captain-2", "assign-0001"), { status: 502 });
  assert.throws(() => parseCaptainCodHoldReadback({
    actorId: "captain-1",
    assignmentId: "assign-0001",
    hold: {
      orderId: "order-0001",
      storeId: "store-a",
      relationshipRevision: 3,
      orderTotalYer: "300",
      cashYer: "301",
      currency: "YER",
      state: "HELD",
    },
  }, "captain-1", "assign-0001"), { status: 502 });
});

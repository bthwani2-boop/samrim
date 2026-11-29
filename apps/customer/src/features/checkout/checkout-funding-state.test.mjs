import assert from "node:assert/strict";
import { test } from "node:test";
import { alignCheckoutFunding } from "./checkout-funding-state.ts";

const evidence = Object.freeze({
  kind: "ready",
  balance: Object.freeze({
    actorId: "customer-a",
    currency: "YER",
    balanceYer: "9007199254740993",
    availableYer: "9007199254740992",
  }),
  expiresAt: 20000,
});

test("checkout admits only current WLT evidence for the verified cart actor", () => {
  assert.equal(alignCheckoutFunding("customer-a", evidence, 10000), evidence);
  assert.equal(alignCheckoutFunding("customer-a", evidence, 19999), evidence);
  for (const actor of ["customer-b", ""]) {
    assert.deepEqual(alignCheckoutFunding(actor, evidence, 10000), { kind: "signed-out" });
  }
  for (const now of [20000, 20001]) {
    assert.deepEqual(alignCheckoutFunding("customer-a", evidence, now), { kind: "signed-out" });
  }
  for (const expiresAt of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(alignCheckoutFunding("customer-a", { ...evidence, expiresAt }, 10000), {
      kind: "signed-out",
    });
  }
});

test("checkout does not turn unavailable or signed-out wallet evidence into funding", () => {
  for (const kind of ["signed-out", "unavailable"]) {
    const result = Object.freeze({ kind });
    assert.equal(alignCheckoutFunding("customer-a", result, 10000), result);
  }
});

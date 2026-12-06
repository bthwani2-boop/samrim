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
  assert.equal(alignCheckoutFunding("customer-a", undefined, evidence, 10000), evidence);
  assert.equal(alignCheckoutFunding("customer-a", undefined, evidence, 19999), evidence);
  for (const actor of ["customer-b", ""]) {
    assert.deepEqual(alignCheckoutFunding(actor, undefined, evidence, 10000), { kind: "signed-out" });
  }
  for (const now of [20000, 20001]) {
    assert.deepEqual(alignCheckoutFunding("customer-a", undefined, evidence, now), { kind: "signed-out" });
  }
  for (const expiresAt of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(alignCheckoutFunding("customer-a", undefined, { ...evidence, expiresAt }, 10000), {
      kind: "signed-out",
    });
  }
});

test("checkout does not turn unavailable or signed-out wallet evidence into funding", () => {
  for (const kind of ["signed-out", "unavailable"]) {
    const result = Object.freeze({ kind });
    assert.equal(alignCheckoutFunding("customer-a", undefined, result, 10000), result);
  }
});

test("checkout funding must retain the exact browser family, including native absence", () => {
  const family = "12345678-1234-4234-8234-123456789abc";
  const bound = {...evidence, familyId: family};
  assert.equal(alignCheckoutFunding("customer-a",family,bound,10000),bound);
  assert.deepEqual(alignCheckoutFunding("customer-a",undefined,bound,10000),{kind:"signed-out"});
  assert.deepEqual(alignCheckoutFunding("customer-a",family,evidence,10000),{kind:"signed-out"});
  assert.deepEqual(alignCheckoutFunding("customer-a","12345678-1234-4234-8234-123456789abd",bound,10000),{kind:"signed-out"});
});

test("funding evidence cannot be admitted by a nonfinite time projection", () => {
  for (const instant of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(alignCheckoutFunding("customer-a", undefined, evidence, instant), { kind: "signed-out" });
  }
});

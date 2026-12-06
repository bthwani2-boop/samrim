import assert from "node:assert/strict";
import { test } from "node:test";

test("shared policy settlement distinguishes write refusal from readback denial and abort", async () => {
  const { policyLifetime, reconcilePolicyReceipt } = await import("./policy-reconciliation.ts");
  const { DshPublicError } = await import("@bthwani/dsh");
  const committed = {version: 7, reason: "exact"};
  const receipt = {policy: committed, replay: true};
  const lifetime = policyLifetime();
  const fail = async () => { throw new DshPublicError(403, "STORE_OPERATION_FORBIDDEN"); };
  assert.deepEqual(await reconcilePolicyReceipt(lifetime, fail, async () => assert.fail("read after refusal")), {status:"denied"});
  assert.deepEqual(await reconcilePolicyReceipt(lifetime, async () => receipt, fail), {status:"unknown",readDenied:true});
  for (const read of [null, {version:6}, {version:7,reason:"other"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(lifetime, async () => receipt, async () => read), {status:"unknown"});
  }
  for (const current of [committed,{version:8,reason:"later"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(lifetime, async () => receipt, async () => current),
      {status:"confirmed",current,replay:true,superseded:current.version>7});
  }
  const cancelled = new AbortController();
  assert.deepEqual(await reconcilePolicyReceipt(policyLifetime(cancelled.signal), async () => {
    cancelled.abort(); return receipt;
  }, async () => assert.fail("read after abort")), {status:"unknown"});
  assert.deepEqual(await reconcilePolicyReceipt(policyLifetime(cancelled.signal), async () => assert.fail("write after abort"), async () => null), {status:"unknown"});
});

test("policy settlement refuses elapsed or regressing clocks before dispatch and between receipt phases", async t => {
  const { policyLifetime, reconcilePolicyReceipt } = await import("./policy-reconciliation.ts");
  const { DshPublicError } = await import("@bthwani/dsh");
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const receipt = { policy: { version: 7 }, replay: false };
  for (const corrupt of [99, NaN, Infinity, 10100]) {
    now = 100;
    const before = policyLifetime();
    now = corrupt;
    assert.deepEqual(await reconcilePolicyReceipt(before, async () => assert.fail("expired write"), async () => assert.fail("expired read")), {status:"unknown"});
    now = 100;
    const afterWrite = policyLifetime();
    assert.deepEqual(await reconcilePolicyReceipt(afterWrite, async () => { now = corrupt; return receipt; }, async () => assert.fail("expired read")), {status:"unknown"});
    now = 100;
    const afterRead = policyLifetime();
    assert.deepEqual(await reconcilePolicyReceipt(afterRead, async () => receipt, async () => { now = corrupt; return receipt.policy; }), {status:"unknown"});
    now = 100;
    const refusal = policyLifetime();
    assert.deepEqual(await reconcilePolicyReceipt(refusal, async () => { now = corrupt; throw new DshPublicError(403,"FORBIDDEN"); }, async () => assert.fail("read after refusal")), {status:"unknown"});
  }
});

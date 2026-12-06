import assert from "node:assert/strict";
import { test } from "node:test";

test("shared policy settlement distinguishes write refusal from readback denial and abort", async () => {
  const { reconcilePolicyReceipt } = await import("./policy-reconciliation.ts");
  const { DshPublicError } = await import("@bthwani/dsh");
  const committed = {version: 7, reason: "exact"};
  const receipt = {policy: committed, replay: true};
  const signal = new AbortController().signal;
  const fail = async () => { throw new DshPublicError(403, "STORE_OPERATION_FORBIDDEN"); };
  assert.deepEqual(await reconcilePolicyReceipt(signal, fail, async () => assert.fail("read after refusal")), {status:"denied"});
  assert.deepEqual(await reconcilePolicyReceipt(signal, async () => receipt, fail), {status:"unknown",readDenied:true});
  for (const read of [null, {version:6}, {version:7,reason:"other"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(signal, async () => receipt, async () => read), {status:"unknown"});
  }
  for (const current of [committed,{version:8,reason:"later"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(signal, async () => receipt, async () => current),
      {status:"confirmed",current,replay:true,superseded:current.version>7});
  }
  const cancelled = new AbortController();
  assert.deepEqual(await reconcilePolicyReceipt(cancelled.signal, async () => {
    cancelled.abort(); return receipt;
  }, async () => assert.fail("read after abort")), {status:"unknown"});
  assert.deepEqual(await reconcilePolicyReceipt(cancelled.signal, async () => assert.fail("write after abort"), async () => null), {status:"unknown"});
});

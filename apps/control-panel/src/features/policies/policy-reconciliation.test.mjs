import assert from "node:assert/strict";
import { test } from "node:test";
import { session } from "../../../tests/operator-browser-fixture.mjs";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";

test("shared policy settlement distinguishes write refusal from readback denial and abort", async () => {
  const { reconcilePolicyReceipt } = await import("./policy-reconciliation.ts");
  const { DshPublicError } = await import("@bthwani/dsh");
  const committed = {version: 7, reason: "exact"};
  const receipt = {policy: committed, replay: true};
  const evidence = value => ({ value, expiresAt: Date.now() + 60000 });
  const lifetime = dshCommandLifetime("store-policy", session());
  const fail = async () => { throw new DshPublicError(403, "STORE_OPERATION_FORBIDDEN"); };
  assert.deepEqual(await reconcilePolicyReceipt(lifetime, fail, async () => assert.fail("read after refusal")), {status:"denied"});
  assert.deepEqual(await reconcilePolicyReceipt(lifetime, async () => evidence(receipt), fail), {status:"unknown",readDenied:true});
  for (const read of [null, {version:6}, {version:7,reason:"other"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(lifetime, async () => evidence(receipt), async () => evidence(read)), {status:"unknown"});
  }
  for (const current of [committed,{version:8,reason:"later"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(lifetime, async () => evidence(receipt), async () => evidence(current)),
      {status:"confirmed",current,replay:true,superseded:current.version>7});
  }
  const cancelled = new AbortController();
  assert.deepEqual(await reconcilePolicyReceipt(dshCommandLifetime("store-policy", session(), cancelled.signal), async () => {
    cancelled.abort(); return evidence(receipt);
  }, async () => assert.fail("read after abort")), {status:"unknown"});
  assert.deepEqual(await reconcilePolicyReceipt(dshCommandLifetime("store-policy", session(), cancelled.signal), async () => assert.fail("write after abort"), async () => null), {status:"unknown"});
});

test("policy settlement refuses elapsed or regressing clocks before dispatch and between receipt phases", async t => {
  const { reconcilePolicyReceipt } = await import("./policy-reconciliation.ts");
  const { DshPublicError } = await import("@bthwani/dsh");
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const receipt = { policy: { version: 7 }, replay: false };
  const evidence = value => ({ value, expiresAt: Date.now() + 60000 });
  for (const corrupt of [99, NaN, Infinity, 10100]) {
    now = 100;
    const before = dshCommandLifetime("store-policy", session());
    now = corrupt;
    assert.deepEqual(await reconcilePolicyReceipt(before, async () => assert.fail("expired write"), async () => assert.fail("expired read")), {status:"unknown"});
    now = 100;
    const afterWrite = dshCommandLifetime("store-policy", session());
    assert.deepEqual(await reconcilePolicyReceipt(afterWrite, async () => { now = corrupt; return evidence(receipt); }, async () => assert.fail("expired read")), {status:"unknown"});
    now = 100;
    const afterRead = dshCommandLifetime("store-policy", session());
    assert.deepEqual(await reconcilePolicyReceipt(afterRead, async () => evidence(receipt), async () => { now = corrupt; return evidence(receipt.policy); }), {status:"unknown"});
    now = 100;
    const refusal = dshCommandLifetime("store-policy", session());
    assert.deepEqual(await reconcilePolicyReceipt(refusal, async () => { now = corrupt; throw new DshPublicError(403,"FORBIDDEN"); }, async () => assert.fail("read after refusal")), {status:"unknown"});
  }
});

test("settlement admits only the earliest absolute evidence, including definitive refusal", async t => {
  const { reconcilePolicyReceipt } = await import("./policy-reconciliation.ts");
  const { DshPublicError } = await import("@bthwani/dsh");
  const start = Date.parse("2026-12-06T12:00:00Z");
  let mono = 0;
  t.mock.timers.enable({apis:["Date"], now:start});
  t.mock.method(performance,"now",()=>mono);
  const policy = {version:7}, receipt = {policy,replay:false};
  const evidence = (value, expiresAt = start+1000) => ({value,expiresAt});
  const lifetime = dshCommandLifetime("store-policy", session());
  assert.deepEqual(await reconcilePolicyReceipt(lifetime, async()=>evidence(receipt), async()=> {
    mono=1001;t.mock.timers.setTime(start-10000);
    return evidence({...policy,version:8},start+60000);
  }),{status:"unknown"});
  assert.equal(lifetime.current(),false);
  mono=0;t.mock.timers.setTime(start);
  for(const expiresAt of [undefined,NaN,Infinity,start,start+0.5]){
    const rejected=dshCommandLifetime("store-policy", session());
    assert.deepEqual(await reconcilePolicyReceipt(rejected,async()=>({value:receipt,expiresAt}),async()=>assert.fail("invalid write evidence admitted")),{status:"unknown"});
  }
  const refusal=dshCommandLifetime("store-policy", session());
  assert.deepEqual(await reconcilePolicyReceipt(refusal,async()=>{
    mono=1001;
    throw new DshPublicError(403,"FORBIDDEN",start+1000);
  },async()=>assert.fail("read after expired refusal")),{status:"unknown"});
});

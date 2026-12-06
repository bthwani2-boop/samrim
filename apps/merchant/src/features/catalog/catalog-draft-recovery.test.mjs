import assert from "node:assert/strict";
import { test } from "node:test";
import { withMerchantCommandJournal } from "../mutation-recovery/command-journal.ts";
import { canSettleDraftConflict, draftRecoveryPayload, draftRecoveryScope, parseDraftAttempt, parseImportAttempt, sameDraftAttempt } from "./catalog-command-recovery.ts";

const base = { operationId:"catalog-op-0001",fingerprint:"a".repeat(64),expectedVersion:null };
const parse = (record,mode) => parseDraftAttempt(JSON.stringify(record),mode);

test("existing private and edit recovery identity and payload remain byte-compatible",()=>{
  assert.equal(draftRecoveryScope("merchant-a","store-a","private"),JSON.stringify(["merchant-a","store-a",null]));
  assert.equal(draftRecoveryScope("merchant-a","store-a","edit","offer-a"),JSON.stringify(["merchant-a","store-a","offer-a"]));
  assert.equal(draftRecoveryPayload("private","Rice","100",2,null),JSON.stringify(["Rice","100",2,null]));
  assert.equal(draftRecoveryPayload("edit","Rice","100",2,1),JSON.stringify(["Rice","100",2,1]));
  assert.deepEqual(parse(base,"private"),base);
  assert.deepEqual(parse({...base,expectedVersion:1},"edit"),{...base,expectedVersion:1});
  assert.equal(parseDraftAttempt(null,"shared"),null);
});

test("shared recovery retains one operation and variant, never name/price/stock",()=>{
  const record={...base,variantId:"variant-a"};
  assert.deepEqual(parse(record,"shared"),record);
  assert.ok(Object.isFrozen(parse(record,"shared")));
  assert.notEqual(draftRecoveryScope("merchant-a","store-a","shared"),draftRecoveryScope("merchant-a","store-a","private"));
  assert.notEqual(draftRecoveryScope("merchant-a","store-a","shared"),draftRecoveryScope("merchant-a","store-b","shared"));
  const f=(id,name="Rice",price="100",stock=2)=>draftRecoveryPayload("shared",name,price,stock,null,id);
  assert.notEqual(f("variant-a"),f("variant-b"));
  assert.notEqual(f("variant-a"),f("variant-a","Other"));
  assert.notEqual(f("variant-a"),f("variant-a","Rice","101"));
  assert.notEqual(f("variant-a"),f("variant-a","Rice","100",3));
  assert.throws(()=>draftRecoveryPayload("shared","Rice","100",2,null,"../bad"));
  assert.throws(()=>draftRecoveryPayload("shared","Rice","100",2,1,"variant-a"));
  for(const bad of [null,[],base,{...record,variantId:"INVALID"},{...record,expectedVersion:1},
    {...record,operationId:"short"},{...record,fingerprint:"bad"},{...record,name:"Rice"},{...record,priceYer:"100"}]){
    assert.throws(()=>parse(bad,"shared"));
  }
  assert.throws(()=>parse(record,"private"));
  assert.throws(()=>parse(base,"edit"));
});

test("only the exact no-effect owner conflict may settle an attempt",()=>{
  for(const code of ["SHARED_VARIANT_UNAVAILABLE","SHARED_OFFER_EXISTS"]){
    assert.equal(canSettleDraftConflict("shared",409,code),true);
    assert.equal(canSettleDraftConflict("private",409,code),false);
    assert.equal(canSettleDraftConflict("shared",503,code),false);
  }
  assert.equal(canSettleDraftConflict("edit",409,"CATALOG_DRAFT_VERSION_CONFLICT"),true);
  for(const code of ["IDEMPOTENCY_KEY_REUSED","OPERATION_RESULT_UNKNOWN","INVALID_STORE_DRAFT","FORBIDDEN"]){
    assert.equal(canSettleDraftConflict("shared",409,code),false);
  }
});

test("all catalog draft recovery modes reject ambiguous durable command identity", () => {
  for (const [mode, record] of [
    ["private", base], ["edit", { ...base, expectedVersion: 1 }],
    ["shared", { ...base, variantId: "variant-a" }],
  ]) {
    const raw = JSON.stringify(record);
    for (const invalid of [
      raw.replace('"operationId":', '"operationId":"different-op", "operationId":'),
      raw.replace('"operationId":', '"\\u006fperationId":"different-op", "operationId":'),
      raw.replace('"fingerprint":', '"fingerprint":"' + "b".repeat(64) + '","fingerprint":'),
      raw + " {}",
      ...(mode === "edit" ? [
        raw.replace('"expectedVersion":1', '"expectedVersion":1.00000000000000001'),
        raw.replace('"expectedVersion":1', '"expectedVersion":0.99999999999999999'),
      ] : []),
      ...(mode === "shared" ? [raw.replace('"variantId":', '"variantId":"variant-b","variantId":')] : []),
    ]) {
      assert.notEqual(invalid, raw);
      assert.throws(() => parseDraftAttempt(invalid, mode));
    }
    assert.deepEqual(parseDraftAttempt(raw.replace('"operationId":', '"\\u006fperationId":'), mode), record);
  }
});

test("import recovery admits one exact run and fingerprint, never an ambiguous receipt", () => {
  const attempt = { runId: "fixture-run-001", fingerprint: "a".repeat(64) };
  const raw = JSON.stringify(attempt);
  assert.equal(parseImportAttempt(null), null);
  assert.deepEqual(parseImportAttempt(raw), attempt);
  for (const invalid of [
    raw.replace('"runId":', '"runId":"different-run","runId":'),
    raw.replace('"runId":', '"\\u0072unId":"different-run","runId":'),
    raw.replace('"fingerprint":', '"fingerprint":"' + "b".repeat(64) + '","fingerprint":'),
    raw + " {}",
    ...[null, [], {}, { ...attempt, extra: true }, { ...attempt, runId: 123 }, { ...attempt, fingerprint: "invalid" }].map(JSON.stringify),
  ]) {
    assert.throws(() => parseImportAttempt(invalid));
  }
  assert.deepEqual(parseImportAttempt(raw.replace('"runId":', '"\\u0072unId":')), attempt);
});

test("catalog journal requires durable readback and never removes a successor", async () => {
  const attempt = { runId: "fixture-run-001", fingerprint: "a".repeat(64) };
  let raw = null, suppress = true, dispatched = 0;
  const port = {
    read: async () => raw,
    write: async (_key, next) => { if (!suppress) raw = next; },
    lock: async (_key, action) => action(),
  };
  const run = action => withMerchantCommandJournal(port, "original-key", parseImportAttempt, action);
  await assert.rejects(run(async journal => {
    await journal.replace(attempt);
    dispatched++;
  }), /RECOVERY_UNCONFIRMED/);
  assert.equal(dispatched, 0);
  suppress = false;
  await run(async journal => { await journal.replace(attempt); await journal.confirm(); dispatched++; });
  assert.equal(dispatched, 1);
  suppress = true;
  await assert.rejects(run(async journal => journal.replace(null)), /RECOVERY_UNCONFIRMED/);
  assert.deepEqual(parseImportAttempt(raw), attempt);
  const successor = { ...attempt, runId: "fixture-run-002" };
  await assert.rejects(run(async journal => { raw = JSON.stringify(successor); await journal.replace(null); }), /RECOVERY_CHANGED/);
  assert.deepEqual(parseImportAttempt(raw), successor);
  suppress = false;
  await run(async journal => journal.replace(null));
  assert.equal(raw, null);
});

test("draft recovery compares all generation fields", () => {
  assert.equal(sameDraftAttempt(base, { ...base }), true);
  for (const changed of [{ ...base, fingerprint: "b".repeat(64) }, { ...base, expectedVersion: 1 },
    { ...base, variantId: "variant-a" }, { ...base, operationId: "catalog-op-0002" }, null]) {
    assert.equal(sameDraftAttempt(base, changed), false);
  }
});

test("a retired catalog journal cannot confirm or mutate an unchanged retained generation", async () => {
  const original={runId:"fixture-run-001",fingerprint:"a".repeat(64)};
  const replacement={...original,runId:"fixture-run-002"};
  let raw=JSON.stringify(original),writes=0,old;
  const port={read:async()=>raw,write:async(_key,next)=>{writes++;raw=next;},lock:async(_key,action)=>action()};
  await withMerchantCommandJournal(port,"scope",parseImportAttempt,async j=>{old=j;});
  await assert.rejects(old.confirm(),/RECOVERY_CHANGED/);
  await assert.rejects(old.replace(replacement),/RECOVERY_CHANGED/);
  assert.equal(writes,0);
  assert.deepEqual(parseImportAttempt(raw),original);
});

test("an unknown catalog storage transition poisons the visit instead of permitting a second write", async () => {
  const attempt={runId:"fixture-run-001",fingerprint:"a".repeat(64)};
  let raw=null,writes=0;
  const port={read:async()=>raw,write:async(_key,next)=>{writes++;if(writes>1)raw=next;},lock:async(_key,action)=>action()};
  await withMerchantCommandJournal(port,"scope",parseImportAttempt,async journal=>{
    await assert.rejects(journal.replace(attempt),/RECOVERY_UNCONFIRMED/);
    await assert.rejects(journal.replace(attempt),/RECOVERY_CHANGED/);
  });
  assert.equal(raw,null);
  assert.equal(writes,1);
});

test("catalog exclusion is retained until an unawaited storage effect actually finishes",async()=>{
  const attempt={runId:"fixture-run-001",fingerprint:"a".repeat(64)};
  let raw=null,tail=Promise.resolve(),work;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const port={read:async()=>raw,write:async(_key,next)=>{entered.resolve();await release.promise;raw=next;},
    lock:(_key,action)=>{const next=tail.then(action);tail=next.then(()=>undefined,()=>undefined);return next;}};
  const first=withMerchantCommandJournal(port,"scope",parseImportAttempt,async journal=>{
    work=journal.replace(attempt);void work.catch(()=>undefined);await entered.promise;
  });
  const result=first.then(()=> "returned",()=> "rejected");
  await entered.promise;
  const next=withMerchantCommandJournal(port,"scope",parseImportAttempt,async journal=>journal.attempt);
  try{
    assert.equal(await Promise.race([next,new Promise(resolve=>setImmediate(()=>resolve("locked")))]),"locked");
    assert.equal(await Promise.race([result,new Promise(resolve=>setImmediate(()=>resolve("held")))]),"held");
  }finally{release.resolve();}
  assert.equal(await result,"rejected");
  await work.catch(()=>undefined);
  assert.deepEqual(await next,attempt);
});

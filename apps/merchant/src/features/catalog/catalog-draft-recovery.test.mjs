import assert from "node:assert/strict";
import { test } from "node:test";
import { canSettleDraftConflict, draftRecoveryPayload, draftRecoveryScope, parseDraftAttempt } from "./catalog-draft-recovery.ts";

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

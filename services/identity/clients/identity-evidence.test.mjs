import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalOperatorPermissionCommand, changeOriginalOperatorPermission, parseCustomerPhoneChallenge, parseIssuedIdentitySession, parseVerifiedIdentitySession } from "./index.ts";
import { parseOperatorPermissionChange, parseOperatorPermissionReview } from "./operator-permission-evidence.ts";

const future = () => new Date(Date.now()+60_000).toISOString();
const verified = () => ({ actorId:"fixture-actor",role:"customer",sessionExpiresAt:future() });
const issued = () => ({ accessToken:"A".repeat(43),sessionExpiresAt:future() });
const command = () => ({state:"ACTIVE",expectedVersion:0,operationId:"fixture-operation",reason:"fixture permission reason"});
const phone = () => ({ticket:"a".repeat(48)});

for (const [name,make,parse,key,code] of [
  ["verified session",verified,parseVerifiedIdentitySession,"actorId","OWNER_RESPONSE_INVALID"],
  ["issued session",issued,parseIssuedIdentitySession,"accessToken","OPERATION_RESULT_UNKNOWN"],
  ["phone challenge",phone,parseCustomerPhoneChallenge,"ticket","OPERATION_RESULT_UNKNOWN"],
  ["permission command",command,canonicalOperatorPermissionCommand,"state",null],
]) {
  test(name+" only admits own enumerable JSON data without invoking accessors",()=>{
    const reject=value=>code===null ? assert.equal(parse(value),null) : assert.throws(()=>parse(value),{code});
    const raw=make(); let reads=0;
    const accessor={...raw}; Object.defineProperty(accessor,key,{enumerable:true,get(){reads++;return raw[key]}});
    reject(accessor); assert.equal(reads,0);
    reject(Object.assign(Object.create({inherited:true}),raw));
    reject(Object.assign({...raw},{[Symbol("extra")]:1}));
    const hidden={...raw};Object.defineProperty(hidden,"hidden",{value:1});reject(hidden);
    const without={...raw};delete without[key];reject(Object.assign(Object.create({[key]:raw[key]}),without));
    const denied=new Proxy(raw,{ownKeys(){throw new Error("fixture cannot be captured")}});reject(denied);
    assert.deepEqual(parse(Object.assign(Object.create(null),raw)),name==="phone challenge"?raw.ticket:raw);
  });
}
for(const [name,make,parse,key,replacement] of [
  ["verified session",verified,parseVerifiedIdentitySession,"actorId","other-actor"],
  ["issued session",issued,parseIssuedIdentitySession,"accessToken","B".repeat(42)+"A"],
  ["permission command",command,canonicalOperatorPermissionCommand,"state","REVOKED"],
]) test(name+" retains an immutable detached admission",()=>{
  const raw=make(),receipt=parse(raw),before={...raw};
  assert.notEqual(receipt,raw);
  raw[key]=replacement;
  assert.deepEqual(receipt,before);
  assert.ok(Object.isFrozen(receipt));
  assert.throws(()=>{receipt[key]=replacement},TypeError);
});

test("permission review captures the original row and array data, not inherited or computed entries",()=>{
  const row={permission:"finance",state:"ACTIVE",version:1};
  const envelope={targetActorId:"fixture-actor",permissions:[row]};
  const reject=value=>assert.throws(()=>parseOperatorPermissionReview(value,"fixture-actor"),{code:"OWNER_RESPONSE_INVALID"});
  let reads=0;
  const computed={...row};Object.defineProperty(computed,"version",{enumerable:true,get(){reads++;return 1}});
  reject({...envelope,permissions:[computed]});
  const array=[];Object.defineProperty(array,"0",{enumerable:true,get(){reads++;return row}});
  reject({...envelope,permissions:array});
  reject({...envelope,permissions:new Array(1)});
  reject({...envelope,permissions:[row,row]});
  assert.equal(reads,0);
  const accepted=parseOperatorPermissionReview(envelope,"fixture-actor");
  row.version=2;envelope.permissions.push({...row,permission:"operations"});
  assert.deepEqual(accepted,[{permission:"finance",state:"ACTIVE",version:1}]);
  assert.ok(Object.isFrozen(accepted[0]));
  assert.ok(Object.isFrozen(accepted));
  assert.equal(Reflect.set(accepted, "0", { permission: "finance", state: "REVOKED", version: 1 }), false);
  assert.equal(Reflect.deleteProperty(accepted, "0"), false);
  assert.equal(Reflect.set(accepted, "length", 0), false);
  assert.equal(Reflect.set(accepted, "1", { permission: "operations", state: "ACTIVE", version: 1 }), false);
  assert.deepEqual(accepted, [{permission:"finance",state:"ACTIVE",version:1}]);
  const empty = parseOperatorPermissionReview({ ...envelope, permissions: [] }, "fixture-actor");
  assert.ok(Object.isFrozen(empty));
  assert.equal(Reflect.set(empty, "0", { permission: "finance", state: "ACTIVE", version: 1 }), false);
  assert.deepEqual(empty, []);
});

test("permission mutation keeps detached receipt and rejects computed response or input before dispatch",async()=>{
  const input=canonicalOperatorPermissionCommand(command());
  const raw={targetActorId:"fixture-actor",permission:"finance",state:"ACTIVE",version:1};
  const receipt=parseOperatorPermissionChange(raw,"fixture-actor","finance",input);
  raw.version=2;
  assert.deepEqual(receipt,{permission:"finance",state:"ACTIVE",version:1});
  let reads=0;let dispatches=0;
  Object.defineProperty(raw,"version",{enumerable:true,get(){reads++;return 1}});
  assert.throws(()=>parseOperatorPermissionChange(raw,"fixture-actor","finance",input),{code:"OPERATION_RESULT_UNKNOWN"});
  const computed=command();Object.defineProperty(computed,"state",{enumerable:true,get(){reads++;return "ACTIVE"}});
  const original=globalThis.fetch;
  try{
    globalThis.fetch=()=>{dispatches++;throw new Error("unexpected dispatch")};
    await assert.rejects(()=>changeOriginalOperatorPermission("http://127.0.0.1:3211","A".repeat(43),"fixture-actor","finance",computed),{code:"INVALID_REQUEST"});
  }finally{globalThis.fetch=original}
  assert.equal(reads,0);assert.equal(dispatches,0);
});

test("public permission vocabulary is immutable and cannot admit an injected grant", async () => {
  const { identityOperatorPermissions } = await import("./index.ts");
  assert.equal(Object.isFrozen(identityOperatorPermissions), true);
  assert.throws(() => identityOperatorPermissions.push("synthetic-unadmitted"), TypeError);
  assert.throws(() => { identityOperatorPermissions[0] = "synthetic-unadmitted"; }, TypeError);
  assert.equal(identityOperatorPermissions.includes("synthetic-unadmitted"), false);
  assert.throws(() => parseOperatorPermissionReview({ targetActorId: "operator-a", permissions: [
    { permission: "synthetic-unadmitted", state: "ACTIVE", version: 1 },
  ] }, "operator-a"), { code: "OWNER_RESPONSE_INVALID" });
});

test("native settlement admits exact detached receipts and refuses unusable expiry samples", async () => {
  const { createNativeIdentitySettlement } = await import("./index.ts");
  const initial = verified();
  const signal = new AbortController().signal;
  let getters = 0, installed = 0, observed = 0;
  const check = async () => { installed++; };
  const verify = async () => { observed++; return initial; };
  const forged = { ...initial, get actorId() { getters++; return initial.actorId; } };
  for (const bad of [forged, Object.create(initial), { ...initial, extra: true }]) {
    assert.throws(() => createNativeIdentitySettlement(bad, signal, Date.now, check, verify), { code: "OWNER_RESPONSE_STALE" });
  }
  for (const fault of [NaN, Infinity, -Infinity, -1]) {
    assert.throws(() => createNativeIdentitySettlement({ ...initial }, signal, () => fault, check, verify), { code: "OWNER_RESPONSE_STALE" });
  }
  assert.equal(getters, 0);
  assert.equal(installed, 0);
  assert.equal(observed, 0);
  const later = createNativeIdentitySettlement(initial, signal, Date.now, check, async () => forged);
  await assert.rejects(later.confirm(), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(getters, 0);
  const mutable = { ...initial };
  const clean = createNativeIdentitySettlement(mutable, signal, Date.now, check, verify);
  mutable.actorId = "different";
  const result = await clean.confirm();
  assert.equal(result.session.actorId, initial.actorId);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.session));
  let sample = Date.now();
  const interrupted = createNativeIdentitySettlement(initial, signal, () => sample, async () => { sample = NaN; }, verify);
  await assert.rejects(interrupted.confirm(), { code: "OWNER_RESPONSE_STALE" });
});

test("issued access receipts retain their original expiry observation across reparsing", async t => {
  const { identitySessionClock } = await import("./index.ts");
  const epoch = Date.parse("2026-12-06T12:00:00Z");
  let wall = epoch, elapsed = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => elapsed);
  const input = { ...issued(), sessionExpiresAt: new Date(epoch + 500).toISOString() };
  const first = parseIssuedIdentitySession(input);
  const second = parseIssuedIdentitySession(first);
  assert.equal(identitySessionClock(first), identitySessionClock(second));
  elapsed += 501;
  wall -= 10000;
  for (const prior of [input, first, second]) {
    assert.throws(() => parseIssuedIdentitySession(prior), { code: "OPERATION_RESULT_UNKNOWN" });
  }
});

test("a later verification cannot replace the original issued clock or lengthen its deadline", async t => {
  const { constrainIdentitySessionLifetime, identitySessionClock } = await import("./index.ts");
  const epoch = Date.parse("2026-12-06T12:00:00Z");
  let wall = epoch, elapsed = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => elapsed);
  const issuance = parseIssuedIdentitySession({ ...issued(), sessionExpiresAt: new Date(epoch + 500).toISOString() });
  elapsed += 100;
  wall -= 10000;
  const observation = parseVerifiedIdentitySession({ ...verified(), sessionExpiresAt: new Date(epoch + 60000).toISOString() });
  const receipt = constrainIdentitySessionLifetime(observation, issuance);
  assert.equal(receipt.sessionExpiresAt, issuance.sessionExpiresAt);
  assert.equal(identitySessionClock(receipt)(), epoch + 100);
  elapsed += 401;
  assert.throws(() => constrainIdentitySessionLifetime(observation, issuance), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => parseVerifiedIdentitySession(receipt), { code: "OWNER_RESPONSE_INVALID" });
});

test("native settlement observes the original receipt even when its local clock is still live", async t => {
  const { createNativeIdentitySettlement } = await import("./index.ts");
  const epoch = Date.parse("2026-12-06T12:00:00Z");
  let wall = epoch, elapsed = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => elapsed);
  const receipt = parseVerifiedIdentitySession({ ...verified(), sessionExpiresAt: new Date(epoch + 500).toISOString() });
  let verifies = 0;
  const settlement = createNativeIdentitySettlement(receipt, new AbortController().signal, () => epoch,
    async () => { elapsed += 501; wall -= 10000; },
    async () => { verifies++; return receipt; });
  await assert.rejects(settlement.confirm(), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(verifies, 0);
});

// The same owner primitive serves Customer, Merchant and Captain without
// conflating namespaces or blocking independent credential retirement.
test("native Identity sequencing preserves failure, order and lane isolation", async () => {
  const { createNativeIdentityQueue } = await import("./index.ts");
  const storage = createNativeIdentityQueue(), observation = createNativeIdentityQueue();
  const seen = [];
  let release;
  const blocked = observation.run(async () => { seen.push("read"); await new Promise(resolve => { release = resolve; }); throw Error("read failed"); });
  const failed = assert.rejects(blocked, /read failed/);
  const next = observation.run(async () => { seen.push("next"); return 17; });
  const idle = observation.idle();
  await storage.run(async () => { seen.push("retire"); });
  assert.deepEqual(seen, ["read", "retire"]);
  release(); await failed; assert.equal(await next, 17); await idle;
  assert.deepEqual(seen, ["read", "retire", "next"]);
  await assert.rejects(observation.run(() => { throw Error("sync failed"); }), /sync failed/);
  assert.equal(await observation.run(async () => 23), 23);
});

test("reparsed Identity receipts retain both the original and the enclosing visit observation", async t => {
  const { createIdentityExpiryClock, identitySessionClock, parseBrowserIdentitySession } = await import("./index.ts");
  const epoch = Date.parse("2026-12-06T12:00:00Z");
  let wall = epoch, elapsed = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => elapsed);
  for (const [make, parse, code] of [
    [verified, parseVerifiedIdentitySession, "OWNER_RESPONSE_INVALID"],
    [issued, parseIssuedIdentitySession, "OPERATION_RESULT_UNKNOWN"],
    [() => ({...verified(), familyId:"12345678-1234-4234-8234-123456789abc"}), parseBrowserIdentitySession, "OWNER_RESPONSE_INVALID"],
  ]) {
    wall = epoch; elapsed += 100;
    const original = parse({...make(),sessionExpiresAt:new Date(epoch+15000).toISOString()});
    const enclosing = createIdentityExpiryClock();
    wall = epoch+10000;
    assert.equal(enclosing(), epoch+10000);
    wall = epoch;
    const projected = parse(original,enclosing);
    assert.equal(identitySessionClock(projected)(),epoch+10000);
    assert.equal(identitySessionClock(original)(),epoch);
    elapsed += 5001;
    assert.throws(()=>parse(projected),{code});
    assert.throws(()=>parse(original,enclosing),{code});
    assert.doesNotThrow(()=>parse(original));
    // Malformed independent evidence cannot be masked by a still-live source.
    for(const invalid of [NaN,Infinity,-1])assert.throws(()=>parse(original,()=>invalid),{code});
  }
});

test("native settlement carries its enclosing visit observation into the delivered receipt", async t => {
  const { createIdentityExpiryClock, createNativeIdentitySettlement, identitySessionClock } = await import("./index.ts");
  const epoch = Date.parse("2026-12-06T12:00:00Z");
  let wall=epoch, elapsed=100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>elapsed);
  const source = parseVerifiedIdentitySession({...verified(),sessionExpiresAt:new Date(epoch+15000).toISOString()});
  const visit = createIdentityExpiryClock();
  wall=epoch+10000;
  visit();
  wall=epoch;
  const settlement=createNativeIdentitySettlement(source,new AbortController().signal,visit,async()=>{},async()=>source);
  const result=await settlement.confirm();
  assert.equal(identitySessionClock(result.session)(),epoch+10000);
  elapsed+=5001;
  assert.throws(()=>parseVerifiedIdentitySession(result.session),{code:"OWNER_RESPONSE_INVALID"});
});

test("all Identity receipts permanently reject failed or regressed external observations, including composed visits", async () => {
  const { identitySessionClock, parseBrowserIdentitySession } = await import("./index.ts");
  const epoch = Date.now();
  for (const [make, parse, code] of [
    [verified, parseVerifiedIdentitySession, "OWNER_RESPONSE_INVALID"],
    [issued, parseIssuedIdentitySession, "OPERATION_RESULT_UNKNOWN"],
    [() => ({ ...verified(), familyId: "12345678-1234-4234-8234-123456789abc" }), parseBrowserIdentitySession, "OWNER_RESPONSE_INVALID"],
  ]) {
    for (const invalid of [NaN, Infinity, -1, epoch - 1, Number.MAX_VALUE, new Error("clock unavailable")]) {
      let sample = epoch;
      const external = () => { if (sample instanceof Error) throw sample; return sample; };
      const original = parse({ ...make(), sessionExpiresAt: new Date(epoch + 60_000).toISOString() }, external);
      const independent = () => epoch;
      const composed = parse(original, independent);
      sample = invalid;
      assert.throws(() => parse(composed), { code });
      sample = epoch + 1;
      assert.equal(identitySessionClock(original)(), Infinity);
      assert.throws(() => parse(original), { code });
      assert.throws(() => parse(composed, () => epoch + 2), { code });
      assert.doesNotThrow(() => parse({ ...make(), sessionExpiresAt: new Date(epoch + 60_000).toISOString() }, independent));
    }
  }
});

test("native wall-time observations reject invalid anchors and samples permanently without rejecting legitimate rollback", async t => {
  const { createIdentityExpiryClock } = await import("./index.ts");
  let wall = 100_000, mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  for (const invalid of [-1, NaN, Infinity, 0.5, Number.MAX_VALUE]) {
    wall = invalid;
    const initial = createIdentityExpiryClock();
    wall = 100_000;
    assert.equal(initial(), Infinity);
    const later = createIdentityExpiryClock();
    assert.equal(later(), 100_000);
    wall = invalid;
    assert.equal(later(), Infinity);
    wall = 100_000;
    assert.equal(later(), Infinity);
  }
  const valid = createIdentityExpiryClock();
  wall = 99_000; mono = 200;
  assert.equal(valid(), 100_100);
  wall = 110_000; mono = 300;
  assert.equal(valid(), 110_000);
  wall = 100_000; mono = 400;
  assert.equal(valid(), 110_100);
});

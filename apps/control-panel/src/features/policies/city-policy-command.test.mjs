import assert from "node:assert/strict";
import { test } from "node:test";
import { dshDevelopmentBrowserOrigin, isCityStoreOperationalPolicy } from "@bthwani/dsh";
import { mockDsh, session } from "../../../tests/operator-browser-fixture.mjs";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { readCityPolicyHistory, reconcileCityPolicy as reconcileOwnerPolicy } from "./city-policy-command.ts";

const reconcileCityPolicy = (city, bound, change, signal) => reconcileOwnerPolicy(city, bound, change, dshCommandLifetime("store-policy", bound, signal));

const endpoint = dshDevelopmentBrowserOrigin + "/v1/operators/cities/sanaa/store-availability-policy";
const privateReply = (body, init = {}) => Response.json(body, {
  ...init, headers: { "Cache-Control": "no-store", ...init.headers },
});

const actorId = "operator-1";
const change = {
  operationId: "city-policy-001",
  expectedVersion: 1,
  maxPauseSeconds: 600,
  maxPreparationMinutes: 20,
  reason: "Scheduled synthetic review",
};
const committed = {
  cityId: "sanaa", version: 2, maxPauseSeconds: 600, maxPreparationMinutes: 20,
  changedByActor: "operator-1", changeReason: change.reason, updatedAt: "2026-11-19T05:00:00Z",
};

test("a lost PATCH reply keeps the command uncertain and reconciles the exact payload after a newer write", async (t) => {
  const bound = session(actorId);
  const superseding = { ...committed, version: 3, maxPauseSeconds: 1200, changedByActor: "operator-2" };
  const fetch = mockDsh(t, bound, async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init.credentials,"omit");
    if (init.method === "GET") return privateReply(superseding);
    assert.equal(init.method, "PATCH");
    assert.deepEqual(JSON.parse(init.body), change);
    if (fetch.mock.callCount() === 0) throw new TypeError("Network connection lost");
    return privateReply({ replay: true, policy: committed });
  });

  assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change), { status: "unknown" });
  assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change), {
    status: "confirmed", current: superseding, replay: true, superseded: true,
  });
  assert.equal(fetch.mock.callCount(), 3);
});

test("a successful PATCH still requires a matching or newer independent owner readback", async (t) => {
  const bound = session(actorId);
  const stale = { ...committed, version: 1 };
  const result = { replay: false, policy: committed };
  const fetch = mockDsh(t, bound, async (_url, init) =>
    privateReply(init.method === "PATCH" ? result : stale));
  assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 2);
});

test("a PATCH result for another version, city or command cannot be reported as confirmed", async (t) => {
  const bound = session(actorId);
  for (const conflictingPolicy of [
    { ...committed, version: 3 },
    { ...committed, cityId: "aden" },
    { ...committed, changedByActor: "operator-2" },
    { ...committed, maxPauseSeconds: 601 },
  ]) {
    const fetch = mockDsh(t, bound, async () =>
      privateReply({ replay: true, policy: conflictingPolicy }));
    assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change), { status: "unknown" });
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test("operational policy refuses malformed owner evidence", () => {
  assert.equal(isCityStoreOperationalPolicy(committed, "sanaa"), true);
  for (const invalid of [
    { ...committed, maxPauseSeconds: -1 },
    { ...committed, maxPreparationMinutes: 1441 },
    { ...committed, updatedAt: "not a timestamp" },
    { ...committed, changedByActor: " " },
    { ...committed, changeReason: "" },
    { ...committed, extra: "unknown" },
  ]) assert.equal(isCityStoreOperationalPolicy(invalid, "sanaa"), false);
});

test("operational policy never confirms a different audit identity or reason at the same version", async t => {
  const bound = session(actorId);
  for (const [write, read] of [
    [{ ...committed, changeReason: "Different command" }, committed],
    [committed, { ...committed, changedByActor: "operator-2" }],
    [committed, { ...committed, changeReason: "Different command" }],
    [committed, { ...committed, updatedAt: "2026-11-19T06:00:00Z" }],
  ]) {
    const fetch = mockDsh(t, bound, async (_url, init) =>
      privateReply(init.method === "PATCH" ? { policy: write, replay: false } : read));
    assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change), { status: "unknown" });
    fetch.mock.restore();
  }
});

test("operational policy refuses invalid city and actor before network access", async t => {
  const bound = session(actorId);
  const fetch = mockDsh(t, bound, async () => { throw new Error("unexpected traffic"); });
  for (const [city, actor] of [["../sanaa", actorId], ["https://example.invalid", actorId], ["sanaa", ""]]) assert.deepEqual(await reconcileCityPolicy(city, session(actor), change), {status:"rejected"});
  assert.equal(fetch.mock.callCount(), 0);
});

test("operational policy never confirms cacheable receipts or malformed rejection",async t=>{
  const bound = session(actorId);
  let response=Response.json({policy:committed,replay:false});
  mockDsh(t, bound, async(_url,init)=>init.method==="PATCH"?response:Response.json(committed));
  assert.deepEqual(await reconcileCityPolicy("sanaa",bound,change),{status:"unknown"});
  response=Response.json({code:"UNRELATED"},{status:409,headers:{"Cache-Control":"no-store"}});
  assert.deepEqual(await reconcileCityPolicy("sanaa",bound,change),{status:"unknown"});
});

test("operational policy distinguishes only exact private DSH failures", async t=>{
  const bound = session(actorId);
  let response=privateReply({code:"INVALID_OPERATIONAL_CHANGE"},{status:400});
  mockDsh(t, bound, async()=>response);
  for(const [status,code,outcome] of [[400,"INVALID_OPERATIONAL_CHANGE","rejected"],[401,"UNAUTHENTICATED","denied"],
    [403,"STORE_OPERATION_FORBIDDEN","denied"],[409,"OPERATIONAL_POLICY_VERSION_CONFLICT","conflict"]]){
    response=privateReply({code},{status});
    assert.deepEqual(await reconcileCityPolicy("sanaa",bound,change),{status:outcome});
  }
  for(const value of [null,[],{policy:committed,replay:"yes"},{policy:committed,replay:true,extra:true}]){
    response=privateReply(value);
    assert.deepEqual(await reconcileCityPolicy("sanaa",bound,change),{status:"unknown"});
  }
  const mutable={...change,reason:"\u0085\uFEFFReviewed\u0085"};
  const receipt={...committed,changeReason:"\uFEFFReviewed"};
  t.mock.restoreAll();
  mockDsh(t, bound, async(_url,init)=>{
    if(init.method==="PATCH"){mutable.maxPauseSeconds=1;return privateReply({policy:receipt,replay:true});}
    return privateReply(receipt);
  });
  assert.deepEqual(await reconcileCityPolicy("sanaa",bound,mutable),
    {status:"confirmed",current:receipt,replay:true,superseded:false});
});

const page = { cityId: "sanaa", entries: [{ cityId: "sanaa", version: 4, maxPauseSeconds: 120,
  maxPreparationMinutes: 30, changedByActor: "operator-a", changeReason: "Reviewed limits",
  updatedAt: "2026-11-23T12:00:00Z" }] };

test("Operator audit browser request binds city, actor and cursor to the direct DSH contract", async t => {
  const auditBound = session("operator-a");
  const spy = mockDsh(t, auditBound, async (url, init) => {
    assert.equal(url, endpoint + "/history?limit=10&beforeVersion=5");
    assert.equal(init.method, "GET");
    assert.equal(init.credentials,"omit");
    assert.equal(init.cache, "no-store");
    return privateReply(page);
  });
  assert.deepEqual(await readCityPolicyHistory("sanaa", auditBound, "5"), page);
  await assert.rejects(readCityPolicyHistory("../aden", auditBound));
  await assert.rejects(readCityPolicyHistory("sanaa", auditBound, "0"));
  assert.equal(spy.mock.callCount(), 1);
});
test("Operator audit browser rejects cross-city, denied and abandoned responses", async t => {
  const auditBound = session("operator-a");
  const spy = mockDsh(t, auditBound, async () => privateReply({ ...page, cityId: "aden" }));
  await assert.rejects(readCityPolicyHistory("sanaa", auditBound));
  spy.mock.mockImplementation(async () => privateReply({ code: "STORE_OPERATION_FORBIDDEN" }, { status: 403 }));
  await assert.rejects(readCityPolicyHistory("sanaa", auditBound));
  const controller = new AbortController();
  controller.abort();
  spy.mock.mockImplementation(async () => privateReply(page));
  await assert.rejects(readCityPolicyHistory("sanaa", auditBound, undefined, controller.signal));
});

test("operational history rejects coercible cursors and non-advancing or nonprivate replies",async t=>{
  const auditBound = session("operator-a");
  let response=privateReply(page);
  const calls=mockDsh(t, auditBound, async()=>response);
  for(const cursor of [1,["5"],"9007199254740992","5\n","0","01","1e2","9223372036854775807"]){
    await assert.rejects(readCityPolicyHistory("sanaa",auditBound,cursor),/INVALID_HISTORY_SCOPE/);
  }
  assert.equal(calls.mock.callCount(),0);
  response=privateReply(page);
  await assert.rejects(readCityPolicyHistory("sanaa",auditBound,"4"),/OWNER_RESPONSE_INVALID|INVALID_HISTORY_RESPONSE/);
  response=Response.json(page);
  await assert.rejects(readCityPolicyHistory("sanaa",auditBound),/OWNER_RESPONSE_INVALID/);
});

test("operational command rejects custom serialization, accessors, unsafe values and extra fields before dispatch", async t => {
  const bound = session(actorId);
  let reads = 0;
  const fetch = mockDsh(t, bound, async (_url, init) =>
    privateReply(init.method === "PATCH" ? { policy: committed, replay: false } : committed));
  const accessor = { ...change, get reason() { reads++; return change.reason; } };
  for (const input of [
    { ...change, toJSON() { return { ...change, operationId: "substituted-op" }; } },
    accessor, { ...change, extra: true },
    { ...change, expectedVersion: Number.MAX_SAFE_INTEGER },
    { ...change, maxPauseSeconds: -1 },
  ]) assert.deepEqual(await reconcileCityPolicy("sanaa", bound, input), { status: "rejected" });
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("an unknown operation is restored for exactly the same actor and city, and cannot be replaced or cleared by another command", async t => {
  const bound = session(actorId);
  const { cityPolicyRecovery } = await import("./city-policy-command.ts");
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const pending = { cityId: "sanaa", change: { ...change } };
  cityPolicyRecovery(actorId).retain(storage, pending);
  pending.change.reason = "caller changed";
  const saved = { cityId: "sanaa", change };
  assert.deepEqual(cityPolicyRecovery(actorId).read(storage), saved);
  assert.equal(cityPolicyRecovery("operator-2").read(storage), null);
  for (const other of [{ ...saved, cityId: "aden" }, { ...saved, change: { ...change, operationId: "different-op" } }, { ...saved, change: { ...change, reason: "different" } }]) {
    assert.throws(() => cityPolicyRecovery(actorId).retain(storage, other));
    assert.throws(() => cityPolicyRecovery(actorId).clear(storage, other));
  }
  let calls = 0;
  const bodies = [];
  mockDsh(t, bound, async (_url, init) => {
    if (init.method === "PATCH") {
      bodies.push(init.body);
      if (++calls === 1) throw new TypeError("lost response");
      return privateReply({ policy: committed, replay: true });
    }
    return privateReply(committed);
  });
  const first = cityPolicyRecovery(actorId).read(storage);
  assert.deepEqual(await reconcileCityPolicy(first.cityId, bound, first.change), { status: "unknown" });
  const restored = cityPolicyRecovery(actorId).read(storage);
  assert.deepEqual(await reconcileCityPolicy(restored.cityId, bound, restored.change),
    { status: "confirmed", current: committed, replay: true, superseded: false });
  assert.deepEqual(bodies, [JSON.stringify(change), JSON.stringify(change)]);
  cityPolicyRecovery(actorId).clear(storage, restored);
  assert.equal(cityPolicyRecovery(actorId).read(storage), null);
  cityPolicyRecovery(actorId).retain(storage, saved);
  data.set([...data.keys()][0], "{broken");
  assert.throws(() => cityPolicyRecovery(actorId).read(storage));
  assert.throws(() => cityPolicyRecovery(actorId).retain(storage, saved));
  assert.throws(() => cityPolicyRecovery(actorId).clear(storage, saved));
});

test("pending policy recovery fails closed for malformed storage and invalid scope", async () => {
  const { cityPolicyRecovery } = await import("./city-policy-command.ts");
  let raw = null;
  const storage = { getItem: () => raw, setItem: (_key, value) => { raw = value; }, removeItem: () => { raw = null; } };
  const pending = { cityId: "sanaa", change };
  assert.throws(() => cityPolicyRecovery("").read(storage));
  assert.throws(() => cityPolicyRecovery(actorId).clear(storage, pending));
  for (const value of [null, [], {}, { ...pending, extra: true }, { cityId: "../sanaa", change },
    { cityId: "sanaa", change: { ...change, expectedVersion: -1 } }]) {
    raw = JSON.stringify(value);
    assert.throws(() => cityPolicyRecovery(actorId).read(storage));
  }
  raw = null;
  let getterCalls = 0;
  assert.throws(() => cityPolicyRecovery(actorId).retain(storage, { get cityId() { getterCalls++; return "sanaa"; }, change }));
  assert.equal(getterCalls, 0);
  assert.throws(() => cityPolicyRecovery(actorId).retain(storage, { cityId: "sanaa", [Symbol("extra")]: true }));
  const failure = { ...storage, setItem: () => { throw new Error("quota"); } };
  assert.throws(() => cityPolicyRecovery(actorId).retain(failure, pending), /quota/);
  assert.equal(raw, null);
  const saved = cityPolicyRecovery(actorId).retain(storage, pending);
  assert.equal(Object.isFrozen(saved), true);
  assert.equal(Object.isFrozen(saved.change), true);
  assert.deepEqual(cityPolicyRecovery(actorId).retain(storage, pending), saved);
  assert.throws(() => cityPolicyRecovery(actorId).clear({ ...storage, removeItem: () => { throw new Error("unavailable"); } }, saved), /unavailable/);
  assert.deepEqual(cityPolicyRecovery(actorId).read(storage), saved);
});

test("operational reconciliation never confirms an abandoned or denied readback", async t => {
  const bound = session(actorId);
  const controller = new AbortController();
  let mode = "denied";
  const fetch = mockDsh(t, bound, async (_url, init) => {
    if (init.method === "PATCH") return privateReply({ policy: committed, replay: false });
    if (mode === "denied") return privateReply({ code: "STORE_OPERATION_FORBIDDEN" }, { status: 403 });
    controller.abort();
    return privateReply(committed);
  });
  assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change), { status: "unknown" });
  mode = "abort";
  assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change, controller.signal), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 4);
  assert.deepEqual(await reconcileCityPolicy("sanaa", bound, change, controller.signal), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 4);
});

test("operational recovery normalizes invalid record admission through the shared JSON owner",async()=>{
  const {cityPolicyRecovery}=await import("./city-policy-command.ts");
  const recovery=cityPolicyRecovery(actorId);let raw=null;
  const storage={getItem:()=>raw,setItem:(_key,value)=>{raw=value},removeItem:()=>{raw=null}};
  const pending={cityId:"sanaa",change};
  const hidden={...pending};Object.defineProperty(hidden,"extra",{value:true});
  for(const invalid of [hidden,Object.create(pending),{...pending,[Symbol("extra")]:true},new Proxy({}, {ownKeys(){throw Error("foreign descriptor failure")}})]){
    assert.throws(()=>recovery.retain(storage,invalid),{message:"INVALID_PENDING_POLICY"});
    assert.equal(raw,null);
  }
  assert.deepEqual(recovery.retain(storage,Object.assign(Object.create(null),pending)),pending);
});

test("operational policy cannot join an expired write receipt with newer readback", async t => {
  const { browserLocation, currentSession, json } = await import("../../../tests/operator-browser-fixture.mjs");
  const { identityDevelopmentBrowserOrigin: identity } = await import("@bthwani/identity");
  browserLocation(t);
  const start = Date.parse("2026-12-06T12:00:00Z");
  let mono = 0, phase = "initial", expire = false;
  t.mock.timers.enable({apis:["Date"], now:start});
  t.mock.method(performance,"now",()=>mono);
  const admitted = session(actorId,new Date(start+60000).toISOString());
  const grant=Buffer.alloc(68,7).toString("base64url"), calls=[];
  t.mock.method(globalThis,"fetch",async(raw,init)=>{
    const url=String(raw);
    if(url===identity+"/v1/browser/sessions/current"){
      const expires=phase==="write-settlement"?start+2000:start+60000;
      if(phase==="write-settlement")phase="read-admission";
      return json(currentSession({...admitted,sessionExpiresAt:new Date(expires).toISOString()}));
    }
    if(url===identity+"/v1/browser/sessions/owner-grant")return json({grant,expiresAt:new Date(start+15000).toISOString()});
    assert.equal(url,endpoint);
    assert.equal(init.headers.Authorization,"Bearer "+grant);
    calls.push(init.method);
    if(init.method==="PATCH"){phase="write-settlement";return json({policy:committed,replay:false});}
    assert.equal(init.method,"GET");
    if(expire)mono=2001;
    return json({...committed,version:3});
  });
  assert.deepEqual(await reconcileCityPolicy("sanaa",admitted,change),{status:"confirmed",current:{...committed,version:3},replay:false,superseded:true});
  phase="initial";
  expire=true;
  assert.deepEqual(await reconcileCityPolicy("sanaa",admitted,change),{status:"unknown"});
  assert.deepEqual(calls,["PATCH","GET","PATCH","GET"]);
});

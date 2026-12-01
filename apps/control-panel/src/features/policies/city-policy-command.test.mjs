import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCityPolicy, readCityPolicyHistory, reconcileCityPolicy } from "./city-policy-command.ts";

const endpoint = "/api/policies/cities/sanaa";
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
  const superseding = { ...committed, version: 3, maxPauseSeconds: 1200, changedByActor: "operator-2" };
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init.headers["X-BThwani-Operator"], actorId);
    if (init.method === "GET") return privateReply(superseding);
    assert.equal(init.method, "PATCH");
    assert.deepEqual(JSON.parse(init.body), change);
    if (fetch.mock.callCount() === 0) throw new TypeError("Network connection lost");
    return privateReply({ replay: true, policy: committed });
  });

  assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change), { status: "unknown" });
  assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change), {
    status: "confirmed", current: superseding, replay: true, superseded: true,
  });
  assert.equal(fetch.mock.callCount(), 3);
});

test("a successful PATCH still requires a matching or newer independent owner readback", async (t) => {
  const stale = { ...committed, version: 1 };
  const result = { replay: false, policy: committed };
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) =>
    privateReply(init.method === "PATCH" ? result : stale));
  assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 2);
});

test("a PATCH result for another version, city or command cannot be reported as confirmed", async (t) => {
  for (const conflictingPolicy of [
    { ...committed, version: 3 },
    { ...committed, cityId: "aden" },
    { ...committed, changedByActor: "operator-2" },
    { ...committed, maxPauseSeconds: 601 },
  ]) {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      privateReply({ replay: true, policy: conflictingPolicy }));
    assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change), { status: "unknown" });
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test("operational policy refuses malformed owner evidence", () => {
  assert.deepEqual(parseCityPolicy(committed, "sanaa"), committed);
  for (const invalid of [
    { ...committed, maxPauseSeconds: -1 },
    { ...committed, maxPreparationMinutes: 1441 },
    { ...committed, updatedAt: "not a timestamp" },
    { ...committed, changedByActor: " " },
    { ...committed, changeReason: "" },
    { ...committed, extra: "unknown" },
  ]) assert.equal(parseCityPolicy(invalid, "sanaa"), null);
});

test("operational policy never confirms a different audit identity or reason at the same version", async t => {
  for (const [write, read] of [
    [{ ...committed, changeReason: "Different command" }, committed],
    [committed, { ...committed, changedByActor: "operator-2" }],
    [committed, { ...committed, changeReason: "Different command" }],
    [committed, { ...committed, updatedAt: "2026-11-19T06:00:00Z" }],
  ]) {
    const fetch = t.mock.method(globalThis, "fetch", async (_url, init) =>
      privateReply(init.method === "PATCH" ? { policy: write, replay: false } : read));
    assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change), { status: "unknown" });
    fetch.mock.restore();
  }
});

test("operational policy refuses mismatched endpoint before network access", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected traffic"); });
  for (const [path, city, actor] of [
    ["/api/policies/cities/aden", "sanaa", actorId],
    ["https://example.invalid", "sanaa", actorId],
    [endpoint, "../sanaa", actorId],
    [endpoint, "sanaa", ""],
  ]) assert.deepEqual(await reconcileCityPolicy(path, city, actor, change), { status: "rejected" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("operational policy never confirms cacheable receipts or malformed rejection",async t=>{
  let response=Response.json({policy:committed,replay:false});
  t.mock.method(globalThis,"fetch",async(_url,init)=>init.method==="PATCH"?response:Response.json(committed));
  assert.deepEqual(await reconcileCityPolicy(endpoint,"sanaa",actorId,change),{status:"unknown"});
  response=Response.json({code:"UNRELATED"},{status:409,headers:{"Cache-Control":"no-store"}});
  assert.deepEqual(await reconcileCityPolicy(endpoint,"sanaa",actorId,change),{status:"unknown"});
});

test("operational policy distinguishes only exact private BFF failures", async t=>{
  let response=privateReply({code:"INVALID_REQUEST"},{status:400});
  t.mock.method(globalThis,"fetch",async()=>response);
  for(const [status,code,outcome] of [[400,"INVALID_REQUEST","rejected"],[401,"UNAUTHORIZED","denied"],
    [403,"FORBIDDEN","denied"],[409,"VERSION_CONFLICT","conflict"]]){
    response=privateReply({code},{status});
    assert.deepEqual(await reconcileCityPolicy(endpoint,"sanaa",actorId,change),{status:outcome});
  }
  for(const value of [null,[],{policy:committed,replay:"yes"},{policy:committed,replay:true,extra:true}]){
    response=privateReply(value);
    assert.deepEqual(await reconcileCityPolicy(endpoint,"sanaa",actorId,change),{status:"unknown"});
  }
  const mutable={...change,reason:"\u0085\uFEFFReviewed\u0085"};
  const receipt={...committed,changeReason:"\uFEFFReviewed"};
  t.mock.restoreAll();
  t.mock.method(globalThis,"fetch",async(_url,init)=>{
    if(init.method==="PATCH"){mutable.maxPauseSeconds=1;return privateReply({policy:receipt,replay:true});}
    return privateReply(receipt);
  });
  assert.deepEqual(await reconcileCityPolicy(endpoint,"sanaa",actorId,mutable),
    {status:"confirmed",current:receipt,replay:true,superseded:false});
});

const page = { cityId: "sanaa", entries: [{ cityId: "sanaa", version: 4, maxPauseSeconds: 120,
  maxPreparationMinutes: 30, changedByActor: "operator-a", changeReason: "Reviewed limits",
  updatedAt: "2026-11-23T12:00:00Z" }] };

test("Operator audit browser request binds city, actor and cursor to the existing BFF", async t => {
  const spy = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, endpoint + "?history=1&limit=10&beforeVersion=5");
    assert.equal(init.method, "GET");
    assert.equal(init.headers["X-BThwani-Operator"], "operator-a");
    assert.equal(init.cache, "no-store");
    return privateReply(page);
  });
  assert.deepEqual(await readCityPolicyHistory(endpoint, "sanaa", "operator-a", "5"), page);
  await assert.rejects(readCityPolicyHistory("/api/policies/cities/aden", "sanaa", "operator-a"));
  await assert.rejects(readCityPolicyHistory(endpoint, "sanaa", "operator-a", "0"));
  assert.equal(spy.mock.callCount(), 1);
});
test("Operator audit browser rejects cross-city, denied and abandoned responses", async t => {
  const spy = t.mock.method(globalThis, "fetch", async () => privateReply({ ...page, cityId: "aden" }));
  await assert.rejects(readCityPolicyHistory(endpoint, "sanaa", "operator-a"));
  spy.mock.mockImplementation(async () => privateReply({ code: "FORBIDDEN" }, { status: 403 }));
  await assert.rejects(readCityPolicyHistory(endpoint, "sanaa", "operator-a"));
  const controller = new AbortController();
  controller.abort();
  spy.mock.mockImplementation(async () => privateReply(page));
  await assert.rejects(readCityPolicyHistory(endpoint, "sanaa", "operator-a", undefined, controller.signal));
});

test("operational history rejects coercible cursors and non-advancing or nonprivate replies",async t=>{
  let response=privateReply(page);
  const calls=t.mock.method(globalThis,"fetch",async()=>response);
  for(const cursor of [1,["5"],"9007199254740992","5\n"]){
    await assert.rejects(readCityPolicyHistory(endpoint,"sanaa","operator-a",cursor),/INVALID_HISTORY_SCOPE/);
  }
  assert.equal(calls.mock.callCount(),0);
  response=privateReply(page);
  await assert.rejects(readCityPolicyHistory(endpoint,"sanaa","operator-a","4"),/INVALID_HISTORY_RESPONSE/);
  response=Response.json(page);
  await assert.rejects(readCityPolicyHistory(endpoint,"sanaa","operator-a"),/response invalid/);
});

test("operational command rejects custom serialization, accessors, unsafe values and extra fields before dispatch", async t => {
  let reads = 0;
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) =>
    privateReply(init.method === "PATCH" ? { policy: committed, replay: false } : committed));
  const accessor = { ...change, get reason() { reads++; return change.reason; } };
  for (const input of [
    { ...change, toJSON() { return { ...change, operationId: "substituted-op" }; } },
    accessor, { ...change, extra: true },
    { ...change, expectedVersion: Number.MAX_SAFE_INTEGER },
    { ...change, maxPauseSeconds: -1 },
  ]) assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, input), { status: "rejected" });
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("an unknown operation is restored for exactly the same actor and city, and cannot be replaced or cleared by another command", async t => {
  const { readPendingCityPolicy, savePendingCityPolicy, clearPendingCityPolicy } = await import("./city-policy-command.ts");
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const pending = { cityId: "sanaa", change: { ...change } };
  savePendingCityPolicy(storage, actorId, pending);
  pending.change.reason = "caller changed";
  const saved = { cityId: "sanaa", change };
  assert.deepEqual(readPendingCityPolicy(storage, actorId), saved);
  assert.equal(readPendingCityPolicy(storage, "operator-2"), null);
  for (const other of [{ ...saved, cityId: "aden" }, { ...saved, change: { ...change, operationId: "different-op" } }, { ...saved, change: { ...change, reason: "different" } }]) {
    assert.throws(() => savePendingCityPolicy(storage, actorId, other));
    assert.throws(() => clearPendingCityPolicy(storage, actorId, other));
  }
  let calls = 0;
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init.method === "PATCH") {
      bodies.push(init.body);
      if (++calls === 1) throw new TypeError("lost response");
      return privateReply({ policy: committed, replay: true });
    }
    return privateReply(committed);
  });
  const first = readPendingCityPolicy(storage, actorId);
  assert.deepEqual(await reconcileCityPolicy(endpoint, first.cityId, actorId, first.change), { status: "unknown" });
  const restored = readPendingCityPolicy(storage, actorId);
  assert.deepEqual(await reconcileCityPolicy(endpoint, restored.cityId, actorId, restored.change),
    { status: "confirmed", current: committed, replay: true, superseded: false });
  assert.deepEqual(bodies, [JSON.stringify(change), JSON.stringify(change)]);
  clearPendingCityPolicy(storage, actorId, restored);
  assert.equal(readPendingCityPolicy(storage, actorId), null);
  savePendingCityPolicy(storage, actorId, saved);
  data.set([...data.keys()][0], "{broken");
  assert.throws(() => readPendingCityPolicy(storage, actorId));
  assert.throws(() => savePendingCityPolicy(storage, actorId, saved));
  assert.throws(() => clearPendingCityPolicy(storage, actorId, saved));
});

test("pending policy recovery fails closed for malformed storage and invalid scope", async () => {
  const { readPendingCityPolicy, savePendingCityPolicy, clearPendingCityPolicy } = await import("./city-policy-command.ts");
  let raw = null;
  const storage = { getItem: () => raw, setItem: (_key, value) => { raw = value; }, removeItem: () => { raw = null; } };
  const pending = { cityId: "sanaa", change };
  assert.throws(() => readPendingCityPolicy(storage, ""));
  assert.throws(() => clearPendingCityPolicy(storage, actorId, pending));
  for (const value of [null, [], {}, { ...pending, extra: true }, { cityId: "../sanaa", change },
    { cityId: "sanaa", change: { ...change, expectedVersion: -1 } }]) {
    raw = JSON.stringify(value);
    assert.throws(() => readPendingCityPolicy(storage, actorId));
  }
  raw = null;
  let getterCalls = 0;
  assert.throws(() => savePendingCityPolicy(storage, actorId, { get cityId() { getterCalls++; return "sanaa"; }, change }));
  assert.equal(getterCalls, 0);
  assert.throws(() => savePendingCityPolicy(storage, actorId, { cityId: "sanaa", [Symbol("extra")]: true }));
  const failure = { ...storage, setItem: () => { throw new Error("quota"); } };
  assert.throws(() => savePendingCityPolicy(failure, actorId, pending), /quota/);
  assert.equal(raw, null);
  const saved = savePendingCityPolicy(storage, actorId, pending);
  assert.equal(Object.isFrozen(saved), true);
  assert.equal(Object.isFrozen(saved.change), true);
  assert.deepEqual(savePendingCityPolicy(storage, actorId, pending), saved);
  assert.throws(() => clearPendingCityPolicy({ ...storage, removeItem: () => { throw new Error("unavailable"); } }, actorId, saved), /unavailable/);
  assert.deepEqual(readPendingCityPolicy(storage, actorId), saved);
});

test("operational reconciliation never confirms an abandoned or denied readback", async t => {
  const controller = new AbortController();
  let mode = "denied";
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init.method === "PATCH") return privateReply({ policy: committed, replay: false });
    if (mode === "denied") return privateReply({ code: "FORBIDDEN" }, { status: 403 });
    controller.abort();
    return privateReply(committed);
  });
  assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change), { status: "unknown" });
  mode = "abort";
  assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change, controller.signal), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 4);
  assert.deepEqual(await reconcileCityPolicy(endpoint, "sanaa", actorId, change, controller.signal), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 4);
});

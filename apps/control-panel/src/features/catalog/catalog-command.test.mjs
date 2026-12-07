import assert from "node:assert/strict";
import { test } from "node:test";
import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { mockDsh, session } from "../../../tests/operator-browser-fixture.mjs";
import { categoryCommands, verticalCommands } from "./catalog-command.ts";

const reconcile = (commands, input, signal) => commands.reconcile(input, commands.begin(signal));
const actor = "operator-a";
const vertical = "food";
const attempt = { id: "root", change: { operationId: "category-op-1", expectedVersion: 0, parentId: null, name: "تصنيف", active: true, reason: "Reviewed" } };
function storage() {
  const map = new Map();
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}
test("recovery retains exactly one original operation per actor and vertical", () => {
  const bound = session(actor);
  const s = storage();
  assert.deepEqual(categoryCommands(bound, vertical).retain(s, attempt), attempt);
  assert.deepEqual(categoryCommands(bound, vertical).read(s), attempt);
  assert.equal(categoryCommands(session("operator-b"), vertical).read(s), null);
  assert.equal(categoryCommands(bound, "other").read(s), null);
  const changed = { ...attempt, change: { ...attempt.change, name: "changed" } };
  assert.throws(() => categoryCommands(bound, vertical).retain(s, changed), /PENDING/);
  assert.throws(() => categoryCommands(bound, vertical).clear(s, changed), /CHANGED/);
  assert.deepEqual(categoryCommands(bound, vertical).read(s), attempt);
  categoryCommands(bound, vertical).clear(s, attempt);
  assert.equal(categoryCommands(bound, vertical).read(s), null);
});

test("only a matching owner receipt confirms a category attempt", async t => {
  const bound = session(actor);
  const receipt = { actorId: actor, operationId: attempt.change.operationId, category: { id: "root", verticalId: vertical, parentId: null, name: attempt.change.name, active: true, version: 1 }, replay: true };
  let response = () => new Response(JSON.stringify(receipt), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  let calls = 0;
  mockDsh(t, bound, async (url, options) => {
    calls++;
    assert.equal(url, dshDevelopmentBrowserOrigin + "/v1/operators/verticals/food/categories/root");
    assert.equal(options.method, "PUT");
    assert.equal(options.credentials, "omit");
    assert.deepEqual(JSON.parse(options.body), attempt.change);
    return response();
  });
  const run = signal => reconcile(categoryCommands(bound, vertical), attempt, signal ?? new AbortController().signal);
  assert.deepEqual(await run(), { status: "confirmed", receipt });
  response = () => new Response(JSON.stringify({ ...receipt, actorId: "other" }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  assert.deepEqual(await run(), { status: "unknown" });
  response = () => new Response(JSON.stringify({ code: "CATALOG_CATEGORY_CONFLICT" }), { status: 409, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  assert.deepEqual(await run(), { status: "conflict" });
  response = () => new Response(JSON.stringify({ code: "CATALOG_CATEGORY_CONFLICT" }), { status: 409, headers: { "content-type": "application/json" } });
  assert.deepEqual(await run(), { status: "unknown" });
  const cancel = new AbortController(); cancel.abort();
  assert.deepEqual(await run(cancel.signal), { status: "unknown" });
  assert.equal(calls, 4);
});


test("vertical recovery retains the exact command independently of category scope", async t => {
  const bound = session(actor);
  const s = storage();
  const commands = verticalCommands(bound);
  const input = {id:"food",change:{operationId:"vertical-op-1",expectedVersion:1,active:false,reason:"Reviewed"}};
  assert.deepEqual(commands.retain(s,input),input);
  assert.deepEqual(verticalCommands(bound).read(s),input);
  assert.equal(verticalCommands(session("operator-b")).read(s),null);
  assert.equal(categoryCommands(bound,"food").read(s),null);
  assert.throws(()=>commands.retain(s,{...input,change:{...input.change,active:true}}),/PENDING/);
  const receipt={actorId:actor,operationId:input.change.operationId,vertical:{id:"food",active:false,version:2},replay:true};
  let response=receipt;
  const fetch=mockDsh(t, bound, async(url,opts)=>{
    assert.equal(url,dshDevelopmentBrowserOrigin + "/v1/operators/verticals/food");
    assert.deepEqual(JSON.parse(opts.body),input.change);
    return new Response(JSON.stringify(response),{headers:{"content-type":"application/json","cache-control":"no-store"}});
  });
  assert.deepEqual(await reconcile(commands, input, new AbortController().signal),{status:"confirmed",receipt});
  response={...receipt,vertical:{...receipt.vertical,version:3}};
  assert.deepEqual(await reconcile(commands, input, new AbortController().signal),{status:"unknown"});
  assert.deepEqual(commands.read(s),input);
  assert.equal(fetch.mock.callCount(),2);
  commands.clear(s,input);
  assert.equal(commands.read(s),null);
});

test("catalog recovery rejects accessor-based pending envelopes without evaluating them", async t => {
  const bound = session(actor);
  const commands = categoryCommands(bound, vertical);
  const s = storage();
  let reads = 0;
  const input = { id: attempt.id, get change() { reads++; return attempt.change; } };
  const fetch = mockDsh(t, bound, () => assert.fail("invalid attempt dispatched"));
  assert.throws(() => commands.retain(s, input), /INVALID_CATALOG_ATTEMPT/);
  assert.deepEqual(await reconcile(commands, input, new AbortController().signal), { status: "unknown" });
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(commands.read(s), null);
});

test("catalog recovery never confirms an acknowledgement delivered past the monotonic request cutoff", async t => {
  const bound = session(actor);
  const receipt = { actorId: actor, operationId: attempt.change.operationId,
    category: { id: attempt.id, verticalId: vertical, parentId: null, name: attempt.change.name, active: true, version: 1 }, replay: true };
  let now = 0;
  let cancelled = 0;
  t.mock.method(performance, "now", () => now);
  const commands = categoryCommands(bound, vertical);
  mockDsh(t, bound, async () => {
    now = 10_000;
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(receipt))); controller.close(); },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  });
  // End the stream normally for old implementations that attempt body reading.
  // The correct implementation discards it before reading any body bytes.
  const controller = new AbortController();
  const result = await reconcile(commands, attempt, controller.signal);
  assert.deepEqual(result, { status: "unknown" });
  assert.equal(cancelled, 1);
});

test("catalog recovery keeps pending command on unknown, ambiguous and interrupted owner responses", async t => {
  const bound = session(actor);
  const commands = categoryCommands(bound, vertical);
  const s = storage();
  const captured = commands.retain(s, attempt);
  assert.ok(Object.isFrozen(captured) && Object.isFrozen(captured.change));
  let response;
  const fetch = mockDsh(t, bound, async () => response);
  const run = () => reconcile(commands, captured, new AbortController().signal);
  for (const [status, code, expected] of [
    [400, "INVALID_OPERATIONAL_CHANGE", "rejected"], [404, "STORE_NOT_FOUND", "rejected"],
    [401, "UNAUTHENTICATED", "denied"], [403, "STORE_OPERATION_FORBIDDEN", "denied"],
    [409, "CATALOG_CATEGORY_CONFLICT", "conflict"], [503, "OPERATION_RESULT_UNKNOWN", "unknown"],
    [400, "STORE_OPERATION_FORBIDDEN", "unknown"], [409, "CATALOG_VERTICAL_CONFLICT", "unknown"],
  ]) {
    response = Response.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
    assert.deepEqual(await run(), { status: expected });
    assert.deepEqual(commands.read(s), attempt);
  }
  response = Response.json({ code: "CATALOG_CATEGORY_CONFLICT" }, { status: 409, headers: { "Cache-Control": "public, no-store" } });
  assert.deepEqual(await run(), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 9);
  let release;
  fetch.mock.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const controller = new AbortController();
  const pending = reconcile(commands, captured, controller.signal);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.deepEqual(await pending, { status: "unknown" });
  let cancelled = 0;
  release(new Response(new ReadableStream({ cancel() { cancelled++; } })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.deepEqual(commands.read(s), attempt);
});

test("a refusal beyond the catalog operation cutoff never settles the original command", async t => {
  const bound = session(actor);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const commands = categoryCommands(bound, vertical), saved = storage();
  commands.retain(saved, attempt);
  mockDsh(t, bound, async () => {
    now = 10000;
    return Response.json({code:"CATALOG_CATEGORY_CONFLICT"},{status:409,headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await reconcile(commands, attempt, new AbortController().signal), {status:"unknown"});
  assert.deepEqual(commands.read(saved), attempt);
});

test("catalog recovery admits only the shared detached JSON envelope",()=>{
  const bound = session(actor);
  const commands=categoryCommands(bound,vertical),s=storage();
  const hidden={...attempt};Object.defineProperty(hidden,"extra",{value:true});
  for(const invalid of [hidden,Object.create(attempt),{...attempt,[Symbol("extra")]:true},new Proxy({}, {ownKeys(){throw Error("foreign descriptor failure")}})]){
    assert.throws(()=>commands.retain(s,invalid),{message:"INVALID_CATALOG_ATTEMPT"});
    assert.equal(commands.read(s),null);
  }
  assert.deepEqual(commands.retain(s,Object.assign(Object.create(null),attempt)),attempt);
});

test("both catalog resources retain a reused operation identity as unresolved, never as a version conflict", async t => {
  const bound = session(actor);
  const category = categoryCommands(bound, vertical);
  const verticalOwner = verticalCommands(bound);
  const verticalAttempt = { id: vertical, change: { operationId: "vertical-op-1", expectedVersion: 1, active: false, reason: "Reviewed" } };
  const saved = storage();
  category.retain(saved, attempt);
  verticalOwner.retain(saved, verticalAttempt);
  const fetch = mockDsh(t, bound, async () => Response.json({ code: "IDEMPOTENCY_KEY_REUSED" }, { status: 409, headers: { "Cache-Control": "no-store" } }));
  for (const [commands, original] of [[category, attempt], [verticalOwner, verticalAttempt]]) {
    assert.deepEqual(await reconcile(commands, original, new AbortController().signal), { status: "unknown" });
    assert.deepEqual(commands.read(saved), original);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("catalog command admission refuses a corrupt initial deadline without contacting Identity or DSH", async t => {
  const bound = session(actor);
  let invalidNext = false;
  t.mock.method(performance, "now", () => {
    if (invalidNext) { invalidNext = false; return -100; }
    return 100;
  });
  const commands = categoryCommands(bound, vertical);
  const saved = storage();
  commands.retain(saved, attempt);
  const fetch = mockDsh(t, bound, () => assert.fail("invalid deadline dispatched"));
  invalidNext = true;
  assert.deepEqual(await reconcile(commands, attempt, new AbortController().signal), { status: "unknown" });
  assert.deepEqual(fetch.events, []);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(commands.read(saved), attempt);
});

test("shared settlement retains the shortest actual catalog receipt until journal handoff", async t => {
  const { browserLocation, currentSession, json } = await import("../../../tests/operator-browser-fixture.mjs");
  const { identityDevelopmentBrowserOrigin: identity } = await import("@bthwani/identity");
  browserLocation(t);
  const start = Date.now();
  let mono = performance.now(), dispatched = false;
  const initial = mono;
  t.mock.timers.enable({apis:["Date"], now:start});
  t.mock.method(performance,"now",()=>mono);
  const bound = session(actor,new Date(start+60000).toISOString());
  const grant = Buffer.alloc(68,7).toString("base64url");
  const receipt = {actorId:actor,operationId:attempt.change.operationId,category:{id:"root",verticalId:vertical,parentId:null,name:attempt.change.name,active:true,version:1},replay:false};
  const commands=categoryCommands(bound,vertical), saved=storage();
  commands.retain(saved,attempt);
  let calls=0;
  t.mock.method(globalThis,"fetch",async(raw,init)=>{
    const url=String(raw);
    if(url===identity+"/v1/browser/sessions/current")return json(currentSession({...bound,sessionExpiresAt:new Date(start+(dispatched?1000:60000)).toISOString()}));
    if(url===identity+"/v1/browser/sessions/owner-grant")return json({grant,expiresAt:new Date(start+15000).toISOString()});
    assert.equal(url,dshDevelopmentBrowserOrigin+"/v1/operators/verticals/food/categories/root");
    assert.equal(init.method,"PUT");assert.deepEqual(JSON.parse(init.body),attempt.change);
    calls++;dispatched=true;return json(receipt);
  });
  const signal=new AbortController().signal;
  const other=verticalCommands(bound).begin(signal);
  assert.deepEqual(await commands.reconcile(attempt,other),{status:"unknown"});
  assert.equal(calls,0);
  const lifetime=commands.begin(signal);
  assert.deepEqual(await commands.reconcile(attempt,lifetime),{status:"confirmed",receipt});
  assert.equal(lifetime.current(),true);
  mono=initial+1001;
  t.mock.timers.setTime(start-10000);
  assert.equal(lifetime.current(),false);
  assert.throws(()=>lifetime.requireCurrent(),/DSH_OPERATION_EXPIRED/);
  assert.deepEqual(commands.read(saved),attempt);
  assert.equal(calls,1);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { categoryCommands, verticalCommands } from "./catalog-command.ts";

const actor = "operator-a";
const vertical = "food";
const attempt = { id: "root", change: { operationId: "category-op-1", expectedVersion: 0, parentId: null, name: "تصنيف", active: true, reason: "Reviewed" } };
function storage() {
  const map = new Map();
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}
test("recovery retains exactly one original operation per actor and vertical", () => {
  const s = storage();
  assert.deepEqual(categoryCommands(actor, vertical).retain(s, attempt), attempt);
  assert.deepEqual(categoryCommands(actor, vertical).read(s), attempt);
  assert.equal(categoryCommands("operator-b", vertical).read(s), null);
  assert.equal(categoryCommands(actor, "other").read(s), null);
  const changed = { ...attempt, change: { ...attempt.change, name: "changed" } };
  assert.throws(() => categoryCommands(actor, vertical).retain(s, changed), /PENDING/);
  assert.throws(() => categoryCommands(actor, vertical).clear(s, changed), /CHANGED/);
  assert.deepEqual(categoryCommands(actor, vertical).read(s), attempt);
  categoryCommands(actor, vertical).clear(s, attempt);
  assert.equal(categoryCommands(actor, vertical).read(s), null);
});

test("only a matching owner receipt confirms a category attempt", async t => {
  const receipt = { actorId: actor, operationId: attempt.change.operationId, category: { id: "root", verticalId: vertical, parentId: null, name: attempt.change.name, active: true, version: 1 }, replay: true };
  let response = () => new Response(JSON.stringify(receipt), { headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(url, "/api/catalog/verticals/food/categories/root");
    assert.equal(options.method, "PUT");
    assert.equal(options.headers["X-BThwani-Operator"], actor);
    assert.deepEqual(JSON.parse(options.body), attempt.change);
    return response();
  });
  const run = signal => categoryCommands(actor, vertical).reconcile(attempt, signal ?? new AbortController().signal);
  assert.deepEqual(await run(), { status: "confirmed", receipt });
  response = () => new Response(JSON.stringify({ ...receipt, actorId: "other" }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  assert.deepEqual(await run(), { status: "unknown" });
  response = () => new Response(JSON.stringify({ code: "CATEGORY_CONFLICT" }), { status: 409, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  assert.deepEqual(await run(), { status: "conflict" });
  response = () => new Response(JSON.stringify({ code: "CATEGORY_CONFLICT" }), { status: 409, headers: { "content-type": "application/json" } });
  assert.deepEqual(await run(), { status: "unknown" });
  const cancel = new AbortController(); cancel.abort();
  assert.deepEqual(await run(cancel.signal), { status: "unknown" });
  assert.equal(calls, 4);
});


test("vertical recovery retains the exact command independently of category scope", async t => {
  const s = storage();
  const commands = verticalCommands(actor);
  const input = {id:"food",change:{operationId:"vertical-op-1",expectedVersion:1,active:false,reason:"Reviewed"}};
  assert.deepEqual(commands.retain(s,input),input);
  assert.deepEqual(verticalCommands(actor).read(s),input);
  assert.equal(verticalCommands("operator-b").read(s),null);
  assert.equal(categoryCommands(actor,"food").read(s),null);
  assert.throws(()=>commands.retain(s,{...input,change:{...input.change,active:true}}),/PENDING/);
  const receipt={actorId:actor,operationId:input.change.operationId,vertical:{id:"food",active:false,version:2},replay:true};
  let response=receipt;
  const fetch=t.mock.method(globalThis,"fetch",async(url,opts)=>{
    assert.equal(url,"/api/catalog/verticals/food");
    assert.deepEqual(JSON.parse(opts.body),input.change);
    return new Response(JSON.stringify(response),{headers:{"content-type":"application/json","cache-control":"no-store"}});
  });
  assert.deepEqual(await commands.reconcile(input,new AbortController().signal),{status:"confirmed",receipt});
  response={...receipt,vertical:{...receipt.vertical,version:3}};
  assert.deepEqual(await commands.reconcile(input,new AbortController().signal),{status:"unknown"});
  assert.deepEqual(commands.read(s),input);
  assert.equal(fetch.mock.callCount(),2);
  commands.clear(s,input);
  assert.equal(commands.read(s),null);
});

test("catalog recovery rejects accessor-based pending envelopes without evaluating them", async t => {
  const commands = categoryCommands(actor, vertical);
  const s = storage();
  let reads = 0;
  const input = { id: attempt.id, get change() { reads++; return attempt.change; } };
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid attempt dispatched"));
  assert.throws(() => commands.retain(s, input), /INVALID_CATALOG_ATTEMPT/);
  assert.deepEqual(await commands.reconcile(input, new AbortController().signal), { status: "unknown" });
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(commands.read(s), null);
});

test("catalog recovery never confirms an acknowledgement delivered past the monotonic request cutoff", async t => {
  const commands = categoryCommands(actor, vertical);
  const receipt = { actorId: actor, operationId: attempt.change.operationId,
    category: { id: attempt.id, verticalId: vertical, parentId: null, name: attempt.change.name, active: true, version: 1 }, replay: true };
  let now = 0;
  let cancelled = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now = 10_000;
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(receipt))); controller.close(); },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  });
  // End the stream normally for old implementations that attempt body reading.
  // The correct implementation discards it before reading any body bytes.
  const controller = new AbortController();
  const result = await commands.reconcile(attempt, controller.signal);
  assert.deepEqual(result, { status: "unknown" });
  assert.equal(cancelled, 1);
});

test("catalog recovery keeps pending command on unknown, ambiguous and interrupted owner responses", async t => {
  const commands = categoryCommands(actor, vertical);
  const s = storage();
  const captured = commands.retain(s, attempt);
  assert.ok(Object.isFrozen(captured) && Object.isFrozen(captured.change));
  let response;
  const fetch = t.mock.method(globalThis, "fetch", async () => response);
  const run = () => commands.reconcile(captured, new AbortController().signal);
  for (const [status, code, expected] of [
    [400, "INVALID_REQUEST", "rejected"], [404, "VERTICAL_NOT_FOUND", "rejected"],
    [401, "UNAUTHORIZED", "denied"], [403, "FORBIDDEN", "denied"],
    [409, "CATEGORY_CONFLICT", "conflict"], [503, "OPERATION_RESULT_UNKNOWN", "unknown"],
    [400, "FORBIDDEN", "unknown"], [409, "VERTICAL_CONFLICT", "unknown"],
  ]) {
    response = Response.json({ code }, { status, headers: { "Cache-Control": "private, no-store, max-age=0" } });
    assert.deepEqual(await run(), { status: expected });
    assert.deepEqual(commands.read(s), attempt);
  }
  response = Response.json({ code: "CATEGORY_CONFLICT" }, { status: 409, headers: { "Cache-Control": "public, no-store" } });
  assert.deepEqual(await run(), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 9);
  let release;
  fetch.mock.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const controller = new AbortController();
  const pending = commands.reconcile(captured, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { status: "unknown" });
  let cancelled = 0;
  release(new Response(new ReadableStream({ cancel() { cancelled++; } })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.deepEqual(commands.read(s), attempt);
});

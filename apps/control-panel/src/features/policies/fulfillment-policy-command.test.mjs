import assert from "node:assert/strict";
import { test } from "node:test";
import { clearPendingFulfillment, readFulfillmentPolicy, readPendingFulfillment, reconcileFulfillmentPolicy, savePendingFulfillment } from "./fulfillment-policy-command.ts";

const city = "sanaa", relation = "DIRECT", actor = "operator-a";
const endpoint = "/api/policies/cities/sanaa?fulfillment=DIRECT";
const change = { operationId: "fulfillment-test-001", expectedVersion: 0, allowedModes: ["CUSTOMER_PICKUP"], reason: "Reviewed ceiling" };
const current = { cityId: city, relation, version: 1, allowedModes: ["CUSTOMER_PICKUP"], changedByActor: actor, reason: change.reason, updatedAt: "2026-12-01T00:00:00Z" };
const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

test("reads exact city/relation/actor and does not infer policy on denial", async t => {
  let body = { cityId: city, relation, version: 0, allowedModes: [] };
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init.method, "GET");
    assert.equal(init.headers["X-BThwani-Operator"], actor);
    return reply(body);
  });
  assert.deepEqual(await readFulfillmentPolicy(city, relation, actor), body);
  body = { ...body, relation: "MARKETPLACE" };
  await assert.rejects(readFulfillmentPolicy(city, relation, actor));
  await assert.rejects(readFulfillmentPolicy("../sanaa", relation, actor));
  assert.equal(fetch.mock.callCount(), 2);
});

test("lost acknowledgement retries same payload and verifies independent current owner state", async t => {
  let calls = 0;
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, endpoint);
    if (init.method === "GET") return reply(current);
    bodies.push(init.body);
    if (++calls === 1) throw new Error("lost");
    return reply({ policy: current, replay: true });
  });
  assert.equal((await reconcileFulfillmentPolicy(city, relation, actor, change)).status, "unknown");
  assert.deepEqual(await reconcileFulfillmentPolicy(city, relation, actor, change),
    { status: "confirmed", policy: current, superseded: false });
  assert.deepEqual(bodies, [JSON.stringify(change), JSON.stringify(change)]);
});

test("forged receipts, stale reads and malformed rejection never confirm", async t => {
  let write = reply({ policy: { ...current, changedByActor: "operator-b" }, replay: false });
  let read = current;
  t.mock.method(globalThis, "fetch", async (_url, init) => init.method === "PATCH" ? write : reply(read));
  assert.equal((await reconcileFulfillmentPolicy(city, relation, actor, change)).status, "unknown");
  write = reply({ policy: current, replay: false });
  read = { ...current, reason: "other" };
  assert.equal((await reconcileFulfillmentPolicy(city, relation, actor, change)).status, "unknown");
  write = reply({ code: "VERSION_CONFLICT" }, 409);
  assert.equal((await reconcileFulfillmentPolicy(city, relation, actor, change)).status, "conflict");
  write = reply({ code: "FORBIDDEN" }, 403);
  assert.equal((await reconcileFulfillmentPolicy(city, relation, actor, change)).status, "denied");
  write = reply({ code: "OTHER" }, 400);
  assert.equal((await reconcileFulfillmentPolicy(city, relation, actor, change)).status, "unknown");
});

test("pending recovery is bound to exact scope and cannot be replaced by another operation", () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  savePendingFulfillment(storage, city, relation, actor, change);
  assert.deepEqual(readPendingFulfillment(storage, city, relation, actor), change);
  assert.equal(readPendingFulfillment(storage, city, "MARKETPLACE", actor), null);
  assert.equal(readPendingFulfillment(storage, city, relation, "operator-b"), null);
  const other = { ...change, operationId: "another-operation" };
  assert.throws(() => savePendingFulfillment(storage, city, relation, actor, other));
  assert.throws(() => clearPendingFulfillment(storage, city, relation, actor, other));
  clearPendingFulfillment(storage, city, relation, actor, change);
  assert.equal(readPendingFulfillment(storage, city, relation, actor), null);
});

test("rejects accessor commands and custom iterators without sending or invoking them", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected transport"); });
  let invoked = 0;
  const accessor = { ...change, get reason() { invoked++; return change.reason; } };
  const modes = [...change.allowedModes];
  modes[Symbol.iterator] = function* () { invoked++; yield "PARTNER_CAPTAIN"; };
  for (const invalid of [accessor, { ...change, allowedModes: modes }]) {
    assert.deepEqual(await reconcileFulfillmentPolicy(city, relation, actor, invalid), { status: "rejected" });
  }
  assert.equal(invoked, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("newer independent readback confirms original command but displays newer policy", async t => {
  const newer = { ...current, version: 2, allowedModes: [], reason: "Closed", updatedAt: "2026-12-01T01:00:00Z" };
  t.mock.method(globalThis, "fetch", async (_url, init) =>
    init.method === "PATCH" ? reply({ policy: current, replay: true }) : reply(newer));
  assert.deepEqual(await reconcileFulfillmentPolicy(city, relation, actor, change),
    { status: "confirmed", policy: newer, superseded: true });
});

test("cancellation before reconciliation cannot confirm", async t => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected transport"); });
  controller.abort();
  assert.deepEqual(await reconcileFulfillmentPolicy(city, relation, actor, change, controller.signal), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 0);
});

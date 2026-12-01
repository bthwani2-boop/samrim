import assert from "node:assert/strict";
import { test } from "node:test";
import { clearCategoryAttempt, readCategoryAttempt, reconcileCategory, retainCategoryAttempt } from "./category-command.ts";

const actor = "operator-a";
const vertical = "food";
const attempt = { id: "root", change: { operationId: "category-op-1", expectedVersion: 0, parentId: null, name: "تصنيف", active: true, reason: "Reviewed" } };
function storage() {
  const map = new Map();
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}
test("recovery retains exactly one original operation per actor and vertical", () => {
  const s = storage();
  assert.deepEqual(retainCategoryAttempt(s, actor, vertical, attempt), attempt);
  assert.deepEqual(readCategoryAttempt(s, actor, vertical), attempt);
  assert.equal(readCategoryAttempt(s, "operator-b", vertical), null);
  assert.equal(readCategoryAttempt(s, actor, "other"), null);
  const changed = { ...attempt, change: { ...attempt.change, name: "changed" } };
  assert.throws(() => retainCategoryAttempt(s, actor, vertical, changed), /PENDING/);
  assert.throws(() => clearCategoryAttempt(s, actor, vertical, changed), /CHANGED/);
  assert.deepEqual(readCategoryAttempt(s, actor, vertical), attempt);
  clearCategoryAttempt(s, actor, vertical, attempt);
  assert.equal(readCategoryAttempt(s, actor, vertical), null);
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
  const run = signal => reconcileCategory(actor, vertical, attempt, signal ?? new AbortController().signal);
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

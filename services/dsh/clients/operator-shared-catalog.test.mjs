import assert from "node:assert/strict";
import { test } from "node:test";
import { createOperatorSharedCatalogDraft, listOperatorSharedCatalogProducts } from "./operator-shared-catalog.ts";

const origin = "http://127.0.0.1:3202";
const bearer = Buffer.alloc(32, 7).toString("base64url");
const actor = "operator-a";
const vertical = "grocery";
const items = Array.from({ length: 20 }, (_, index) => ({
  id: `item-${String(index + 1).padStart(2, "0")}`, name: `منتج ${index + 1}`, active: index !== 0,
}));
const page = { actorId: actor, verticalId: vertical, items, nextCursor: "item-20" };
const reply = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });

test("Operator reads one bounded shared registry page using the direct owner contract", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${origin}/v1/operators/verticals/${vertical}/shared-products?after=item-00`);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, `Bearer ${bearer}`);
    return reply(page);
  });
  assert.deepEqual(await listOperatorSharedCatalogProducts(origin, actor, vertical, bearer, "item-00"), page);
  await assert.rejects(listOperatorSharedCatalogProducts(origin, actor, vertical, bearer, "../foreign"), { code: "INVALID_REQUEST" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("shared registry rejects foreign scope, leaked offer fields and inconsistent continuations", async t => {
  let response = page;
  t.mock.method(globalThis, "fetch", async () => reply(response));
  for (const rejected of [
    { ...page, actorId: "operator-b" }, { ...page, verticalId: "pharmacy" },
    { ...page, items: [{ ...items[0], stockUnits: 0 }] }, { ...page, items: [items[0], items[0]] },
    { ...page, items: items.slice(0, 19) }, { ...page, nextCursor: "item-19" },
  ]) {
    response = rejected;
    await assert.rejects(listOperatorSharedCatalogProducts(origin, actor, vertical, bearer), { code: "OWNER_RESPONSE_INVALID" });
  }
});

test("shared draft receipts bind actor, vertical, operation and name without permitting offer data", async t => {
  const change = { operationId: "operator-create-draft-01", name: "عسل", reason: "إدراج للمراجعة" };
  const result = { actorId: actor, verticalId: vertical, operationId: change.operationId,
    productId: "p-shared-one", variantId: "v-shared-one", name: change.name, replay: false };
  let response = result;
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${origin}/v1/operators/verticals/${vertical}/shared-products`);
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), change);
    return reply(response);
  });
  assert.deepEqual(await createOperatorSharedCatalogDraft(origin, actor, vertical, bearer, change), result);
  for (const wrong of [ { ...result, actorId: "operator-b" }, { ...result, name: "قهوة" }, { ...result, offerId: "foreign" } ]) {
    response = wrong;
    await assert.rejects(createOperatorSharedCatalogDraft(origin, actor, vertical, bearer, change), { code: "OPERATION_RESULT_UNKNOWN" });
  }
  await assert.rejects(createOperatorSharedCatalogDraft(origin, actor, vertical, bearer, { ...change, reason: "" }), { code: "INVALID_REQUEST" });
  assert.equal(fetch.mock.callCount(), 4);
});

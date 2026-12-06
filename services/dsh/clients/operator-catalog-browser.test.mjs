import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserOperatorCatalog } from "./index.ts";
import { dshOperations } from "./generated/dsh-operations.ts";

test("Operator catalog admits all six exact direct owner operations and rejects stale or revoked authority", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const actorId = "operator-catalog";
  const firstFamily = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const session = { actorId, role: "operator", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() };
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const vertical = { id: "food", active: true, version: 1 };
  const verticalCommand = { operationId: "catalog-vertical", expectedVersion: 0, active: true, reason: "Registry review" };
  const categoryCommand = { operationId: "catalog-category", expectedVersion: 0, parentId: null, name: "Category", active: true, reason: "Taxonomy review" };
  const category = { id: "root", verticalId: "food", parentId: null, name: "Category", active: true, version: 1 };
  const draftCommand = { operationId: "catalog-shared", name: "Product", reason: "Catalog review" };
  const rows = [
    ["listOperatorCatalogVerticals", "/v1/operators/verticals", undefined, { actorId, items: [vertical] }],
    ["changeOperatorCatalogVertical", "/v1/operators/verticals/food", verticalCommand, { actorId, operationId: verticalCommand.operationId, vertical, replay: false }],
    ["listOperatorCatalogCategories", "/v1/operators/verticals/food/categories", undefined, { actorId, verticalId: "food", items: [category] }],
    ["changeOperatorCatalogCategory", "/v1/operators/verticals/food/categories/root", categoryCommand, { actorId, operationId: categoryCommand.operationId, category, replay: false }],
    ["listOperatorSharedCatalogProducts", "/v1/operators/verticals/food/shared-products", undefined, { actorId, verticalId: "food", items: [{ id: "p-shared", name: "Product", active: false }] }],
    ["createOperatorSharedCatalogDraft", "/v1/operators/verticals/food/shared-products", draftCommand, { actorId, verticalId: "food", operationId: draftCommand.operationId, productId: "p-shared", variantId: "v-shared", name: "Product", replay: false }],
  ];
  let family = firstFamily, deny = false, replaceAfterDispatch = false, wrongReceipt = false;
  let selected, calls = 0;
  const operations = [];
  const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session, familyId: family });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "operator:" + actorId + ":" + firstFamily);
      selected = init.headers["X-Bthwani-Owner-Operation"];
      operations.push(selected);
      if (deny) return json({ error: "FORBIDDEN" }, 403);
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    const [operation, path, command, receipt] = rows.find(row => row[0] === selected);
    assert.equal(url, dsh + path);
    assert.equal(init.method, dshOperations[operation].method);
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    if (command) assert.deepEqual(JSON.parse(init.body), command);
    else assert.equal(init.body, undefined);
    calls++;
    if (replaceAfterDispatch) family = replacement;
    return json(wrongReceipt ? { ...receipt, actorId: "foreign" } : receipt);
  });
  const sdk = createBrowserOperatorCatalog(identity, dsh, { ...session, familyId: firstFamily });
  const signal = () => AbortSignal.timeout(5000);
  const actions = [
    () => sdk.listVerticals(signal()), () => sdk.changeVertical(signal(), "food", verticalCommand),
    () => sdk.listCategories(signal(), "food"), () => sdk.changeCategory(signal(), "food", "root", categoryCommand),
    () => sdk.listSharedProducts(signal(), "food"), () => sdk.createSharedDraft(signal(), "food", draftCommand),
  ];
  for (const [i, action] of actions.entries()) assert.deepEqual((await action()).value, rows[i][3]);
  assert.deepEqual(operations, rows.map(row => row[0]));
  assert.equal(calls, 6);
  assert.throws(() => sdk.listCategories(signal(), ".."), { code: "INVALID_REQUEST" });
  assert.throws(() => sdk.changeCategory(signal(), "food", "root", { ...categoryCommand, parentId: "root" }), { code: "INVALID_REQUEST" });
  assert.throws(() => createBrowserOperatorCatalog(identity, dsh, { ...session, role: "merchant", familyId: firstFamily }), { status: 401 });
  deny = true;
  for (const action of actions) await assert.rejects(action(), { status: 403 });
  assert.equal(calls, 6);
  deny = false;
  wrongReceipt = true;
  await assert.rejects(actions[0](), { code: "OWNER_RESPONSE_INVALID" });
  await assert.rejects(actions[1](), { code: "OPERATION_RESULT_UNKNOWN" });
  wrongReceipt = false;
  replaceAfterDispatch = true;
  await assert.rejects(actions[3](), { code: "OPERATION_RESULT_UNKNOWN" });
  await assert.rejects(actions[4](), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(calls, 9);
});

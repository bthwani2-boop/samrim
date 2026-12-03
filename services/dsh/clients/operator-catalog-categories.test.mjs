import assert from "node:assert/strict";
import test from "node:test";
import { changeOperatorCatalogCategory, parseCatalogCategoryPage, parseCatalogCategoryReceipt, prepareCatalogCategoryChange } from "./operator-catalog-categories.ts";

const actor = "operator-category";
const category = { id: "root", verticalId: "food", parentId: null, name: "فئة", active: true, version: 1 };
const change = { operationId: "command-root", expectedVersion: 0, parentId: null, name: "فئة", active: true, reason: "Initial classification" };
test("category command exact admission", () => {
  assert.deepEqual(prepareCatalogCategoryChange("root", change), change);
  for (const invalid of [{...change, parentId:"root"}, {...change, expectedVersion: -1}, {...change, expectedVersion: Number.MAX_SAFE_INTEGER}, {...change, name:" x"}, {...change, active:"true"}, {...change, actorId:actor}]) {
    assert.equal(prepareCatalogCategoryChange("root", invalid), undefined);
  }
});
test("category page belongs to current actor and vertical with strict keyset order", () => {
  const page = { actorId: actor, verticalId:"food", items:[category] };
  assert.deepEqual(parseCatalogCategoryPage(page, actor, "food"), page);
  for (const invalid of [{...page, actorId:"other"}, {...page, items:[{...category,verticalId:"retail"}]}, {...page,items:[category,category]}, {...page,nextCursor:"root"}, {...page,items:[{...category,parentId:"root"}]}]) {
    assert.equal(parseCatalogCategoryPage(invalid, actor, "food"), undefined);
  }
  assert.equal(parseCatalogCategoryPage(page,actor,"food","root"),undefined);
});
test("immutable receipt must match original command and scope", async (t) => {
  t.mock.method(globalThis,"fetch",async () => new Response(JSON.stringify({actorId:actor,operationId:change.operationId,category,replay:true}),{headers:{"content-type":"application/json","cache-control":"no-store"}}));
  const receipt=await changeOperatorCatalogCategory("http://localhost:8080",actor,"food","root",Buffer.alloc(32, 7).toString("base64url"),change);
  assert.equal(receipt.category.version,1);
  assert.equal(receipt.replay,true);
  await assert.rejects(changeOperatorCatalogCategory("http://localhost:8080",actor,"food","other",Buffer.alloc(32, 7).toString("base64url"),change), {code:"OPERATION_RESULT_UNKNOWN"});
});


test("browser and direct owner share exact receipt validation", () => {
  const result = {actorId:actor,operationId:change.operationId,category,replay:false};
  assert.deepEqual(parseCatalogCategoryReceipt(result, actor, "food", "root", change), result);
  for (const invalid of [{...result,actorId:"other"}, {...result,operationId:"wrong"}, {...result,category:{...category,version:2}}, {...result,category:{...category,name:"other"}}]) {
    assert.equal(parseCatalogCategoryReceipt(invalid, actor, "food", "root", change), undefined);
  }
});

test("explicit undefined is not an omitted catalog continuation", () => {
  const page = { actorId: actor, verticalId: "food", items: [category] };
  assert.equal(parseCatalogCategoryPage({ ...page, nextCursor: undefined }, actor, "food"), undefined);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { filterMerchantStores, merchantStoreSummary } from "./store-directory-model.ts";

const stores = Object.freeze([
  Object.freeze({ id: "market-aden", name: "مخبز عدن", relation: "MARKETPLACE", published: true }),
  Object.freeze({ id: "direct-sanaa", name: "مخبز صنعاء", relation: "DIRECT", published: false }),
  Object.freeze({ id: "market-sanaa", name: "مكتبة صنعاء", relation: "MARKETPLACE", published: true }),
]);

test("directory search combines normalized Store name or ID with publication and relation", () => {
  assert.deepEqual(filterMerchantStores(stores, " مخبز ", "all"), stores.slice(0, 2));
  assert.deepEqual(filterMerchantStores(stores, "صنعاء", "all"), stores.slice(1));
  assert.deepEqual(filterMerchantStores(stores, " ＳＡＮＡＡ ", "unpublished"), [stores[1]]);
  assert.deepEqual(filterMerchantStores(stores, "صنعاء", "published", "MARKETPLACE"), [stores[2]]);
  assert.deepEqual(filterMerchantStores(stores, "صنعاء", "all", "DIRECT"), [stores[1]]);
  assert.deepEqual(filterMerchantStores(stores, "صنعاء", "unpublished", "MARKETPLACE"), []);
});

test("the directory cannot return a Store outside the supplied owner projection", () => {
  assert.deepEqual(filterMerchantStores(stores, "", "all"), stores);
  assert.deepEqual(filterMerchantStores(stores.slice(0, 1), "direct-sanaa", "all"), []);
  assert.deepEqual(filterMerchantStores([], "", "all"), []);
  assert.deepEqual(filterMerchantStores(stores, "not-owned", "all"), []);
});

test("summary reflects only supplied Store publication state without modifying the projection", () => {
  assert.deepEqual(merchantStoreSummary([]), { total: 0, published: 0, unpublished: 0 });
  assert.deepEqual(merchantStoreSummary(stores), { total: 3, published: 2, unpublished: 1 });
  assert.deepEqual(merchantStoreSummary(stores.slice(1, 2)), { total: 1, published: 0, unpublished: 1 });
  assert.deepEqual(merchantStoreSummary(stores.slice(2)), { total: 1, published: 1, unpublished: 0 });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filterMerchantStores,
  merchantMobileSections,
  merchantNavigation,
  merchantStoreSummary,
  navigateMerchantWorkspace,
  workspaceStoreId,
} from "./merchant-workspace-model.ts";

const stores = Object.freeze([
  Object.freeze({ id: "market-aden", name: "مخبز عدن", relation: "MARKETPLACE", published: true }),
  Object.freeze({ id: "direct-sanaa", name: "مخبز صنعاء", relation: "DIRECT", published: false }),
  Object.freeze({ id: "market-sanaa", name: "مكتبة صنعاء", relation: "MARKETPLACE", published: true }),
]);

test("desktop and mobile navigation use unique admitted section identifiers", () => {
  const ids = merchantNavigation.map(item => item.id);
  assert.deepEqual(ids, ["home", "stores", "orders", "products", "inventory", "staff", "insights", "wallet", "account", "more"]);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(merchantMobileSections, ["home", "orders", "products", "wallet", "more"]);
  assert.equal(new Set(merchantMobileSections).size, merchantMobileSections.length);
  for (const id of merchantMobileSections) assert.ok(ids.includes(id));
});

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

test("Store reports open from an owned Store and preserve the exact drill-through return", () => {
  const nav = (location, action, actor = "merchant-a", available = stores) =>
    navigateMerchantWorkspace(location, actor, available, action);
  const home = { section: "home" };
  const details = nav(home, { type: "store", section: "stores", storeId: "market-aden" });
  const report = nav(details, { type: "store", section: "insights", storeId: "market-aden" });
  assert.equal(report.section, "insights");
  assert.equal(workspaceStoreId(report.target, "merchant-a", stores), "market-aden");
  const inventory = nav(report, { type: "report-catalog", storeId: "market-sanaa", status: "stockout" });
  assert.equal(inventory.section, "inventory");
  assert.equal(inventory.status, "stockout");
  assert.equal(workspaceStoreId(inventory.target, "merchant-a", stores), "market-sanaa");
  const returned = nav(inventory, { type: "back" });
  assert.equal(returned.section, "insights");
  assert.equal(workspaceStoreId(returned.target, "merchant-a", stores), "market-sanaa");
  assert.deepEqual(nav(returned, { type: "back" }), details);
  assert.deepEqual(nav(home, { type: "store", section: "insights", storeId: "foreign" }), home);
  assert.deepEqual(nav(home, { type: "store", section: "insights", storeId: "market-aden" }, ""), home);
  assert.deepEqual(nav(home, { type: "report-catalog", storeId: "market-aden", status: "stockout" }), home);
  assert.deepEqual(nav(inventory, { type: "section", section: "insights" }), { section: "insights" });
  assert.equal(workspaceStoreId(inventory.target, "merchant-b", stores), undefined);
  assert.equal(workspaceStoreId(inventory.target, "merchant-a", stores.slice(0, 2)), undefined);
  assert.deepEqual(nav(inventory, { type: "back" }, "merchant-b"), { section: "insights" });
  assert.deepEqual(nav(details, { type: "store", section: "products", storeId: "market-aden" }).returnTo, details);
});

test("generic report navigation, revoked parents and ordinary Store actions keep independent scopes", () => {
  const nav = (location, action, available = stores) =>
    navigateMerchantWorkspace(location, "merchant-a", available, action);
  const home = { section: "home" };
  assert.equal(nav(home, { type: "back" }), home);
  assert.equal(nav(home, { type: "section", section: "home" }), home);
  const directory = nav(home, { type: "stores", publication: "published" });
  const details = nav(directory, { type: "store", section: "stores", storeId: "market-aden" });
  assert.equal(details.publication, "published");
  for (const section of ["products", "inventory"]) {
    const location = nav(details, { type: "store", section, storeId: "market-aden" });
    assert.equal(location.section, section);
    assert.deepEqual(nav(location, { type: "back" }), details);
    assert.deepEqual(nav(location, { type: "back" }, stores.slice(1)), directory);
  }
  const staff = nav(details, { type: "store", section: "staff", storeId: "market-aden" });
  assert.deepEqual(staff, { section: "staff", target: details.target });
  assert.equal(workspaceStoreId(undefined, "merchant-a", stores), undefined);
  const report = nav(home, { type: "section", section: "insights" });
  assert.equal(nav(report, { type: "report-catalog", storeId: "foreign", status: "stockout" }), report);
  const inventory = nav(report, { type: "report-catalog", storeId: "market-sanaa", status: undefined });
  assert.equal(inventory.status, undefined);
  const returned = nav(inventory, { type: "back" });
  assert.equal(workspaceStoreId(returned.target, "merchant-a", stores), "market-sanaa");
  assert.equal(nav(returned, { type: "back" }), returned);
  const scopedReport = nav(details, { type: "store", section: "insights", storeId: "market-aden" });
  const otherInventory = nav(scopedReport, { type: "report-catalog", storeId: "market-sanaa", status: "stockout" });
  assert.deepEqual(nav(otherInventory, { type: "back" }, stores.slice(1)), returned);
});

test("directory navigation retains every filter across details and report drill-through, and closes selection centrally", () => {
  const nav = (location, action, actor = "merchant-a", available = stores) =>
    navigateMerchantWorkspace(location, actor, available, action);
  const filters = { query: "صنعاء", publication: "unpublished", relation: "DIRECT" };
  const directory = nav({ section: "home" }, { type: "stores", publication: "all" });
  const filtered = nav(directory, { type: "directory-filter", filters });
  assert.deepEqual(filtered, { section: "stores", ...filters });
  const details = nav(filtered, { type: "store", section: "stores", storeId: "direct-sanaa" });
  assert.deepEqual(details, { ...filtered, target: { actorId: "merchant-a", storeId: "direct-sanaa" } });
  const report = nav(details, { type: "store", section: "insights", storeId: "direct-sanaa" });
  const inventory = nav(report, { type: "report-catalog", storeId: "direct-sanaa", status: "stockout" });
  assert.deepEqual(nav(nav(inventory, { type: "back" }), { type: "back" }), details);
  assert.deepEqual(nav(details, { type: "directory-list" }), filtered);
  const products = nav(details, { type: "store", section: "products", storeId: "direct-sanaa" });
  assert.deepEqual(nav(products, { type: "back" }, "merchant-a", stores.filter(s => s.id !== "direct-sanaa")), filtered);
  assert.deepEqual(nav(products, { type: "back" }, "merchant-b"), { section: "stores" });
  assert.equal(nav(report, { type: "directory-filter", filters }), report);
  assert.equal(nav(report, { type: "directory-list" }), report);
});

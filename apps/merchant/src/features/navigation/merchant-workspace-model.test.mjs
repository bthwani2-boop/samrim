import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  filterMerchantStores,
  merchantMobileSections,
  merchantNavigation,
  merchantRouteSelection,
  merchantSectionPaths,
  merchantStoreSummary,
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

test("each admitted section has one native route and no competing location engine", () => {
  assert.deepEqual(Object.keys(merchantSectionPaths), merchantNavigation.map(item => item.id));
  assert.equal(new Set(Object.values(merchantSectionPaths)).size, merchantNavigation.length);
});
test("URL Store selection is restricted to the current owner projection and rejects ambiguous input", () => {
  assert.equal(merchantRouteSelection({storeId:"market-aden"}, stores).storeId, "market-aden");
  for (const storeId of ["foreign", "", ["market-aden"], ["market-aden","direct-sanaa"]]) {
    const result=merchantRouteSelection({storeId},stores);
    assert.equal(result.storeId,undefined);assert.equal(result.invalidStore,true);
  }
  assert.equal(merchantRouteSelection({storeId:"market-aden"},stores.slice(1)).invalidStore,true);
  assert.equal(merchantRouteSelection({},stores).invalidStore,false);
});
test("route filters and inventory selectors restore from URL, not a second history", () => {
  const params={query:"صنعاء",publication:"unpublished",relation:"DIRECT",storeId:"direct-sanaa",status:"stockout"};
  const result=merchantRouteSelection(params,stores);
  assert.deepEqual(result.filters,{query:"صنعاء",publication:"unpublished",relation:"DIRECT"});
  assert.equal(result.status,"stockout");assert.equal(result.storeId,"direct-sanaa");
  assert.deepEqual(filterMerchantStores(stores,result.filters.query,result.filters.publication,result.filters.relation),[stores[1]]);
  assert.equal(merchantRouteSelection({status:["stockout","published"]},stores).invalidStatus,true);
  assert.equal(merchantRouteSelection({status:"unknown"},stores).invalidStatus,true);
  assert.deepEqual(merchantRouteSelection({publication:"unknown",relation:["DIRECT"]},stores).filters,{query:"",publication:"all",relation:"all"});
});

test("each workspace route has one native entry and the root owns one admitted Slot", () => {
  const source = relative => readFileSync(new URL(relative, import.meta.url), "utf8");
  for (const [section, route] of Object.entries(merchantSectionPaths)) {
    const prefix = "../../../app" + route;
    const files = [prefix + ".tsx", prefix + "/index.tsx"].filter(file => existsSync(new URL(file, import.meta.url)));
    assert.equal(files.length, 1, route);
    assert.ok(source(files[0]).includes('section="' + section + '"'), route);
  }
  const root = source("../../../app/_layout.tsx");
  assert.match(root, /<MerchantAdmissionProvider><Slot \/><\/MerchantAdmissionProvider>/);
  assert.doesNotMatch(root, /guard=\{false\}|Stack.Protected/);
  const workspace = source("./merchant-workspace.tsx");
  assert.match(workspace, /useLocalSearchParams\(\)/);
  assert.match(workspace, /router\.back\(\)/);
  assert.doesNotMatch(workspace, /navigateMerchantWorkspace|setLocation|returnTo/);
  for (const file of ["../catalog/merchant-private-catalog.tsx", "../insights/insights-screen.tsx", "../finance/wallet-screen.tsx", "../orders/merchant-orders-screen.tsx"]) {
    assert.match(source(file), /onSelectStore/);
    assert.doesNotMatch(source(file), /initialStoreId|setSelection\(|setTarget\(/);
  }
});

test("both admitted surfaces reach More and share the existing account preference presentation", () => {
  const workspace = readFileSync(new URL("./merchant-workspace.tsx", import.meta.url), "utf8");
  assert.ok(merchantMobileSections.includes("more"));
  assert.equal(merchantSectionPaths.more, "/more");
  assert.match(workspace, /item.id === "wallet" \|\| item.id === "account" \|\| item.id === "more"/);
  assert.match(workspace, /merchantNavigation\.map\(item => navigationButton\(item\)\)/);
  assert.match(workspace, /section === "account" \|\| section === "more" \? \(/);
  assert.equal([...workspace.matchAll(/<AppearancePreferences \/>/g)].length, 1);
  assert.equal([...workspace.matchAll(/<DeviceNotificationSettings /g)].length, 1);
  assert.doesNotMatch(workspace, /section === "more" && !web/);
});

test("admitted Store features have no standalone pending capability route or optional Store authority", () => {
  for (const [file, name, scope] of [
    ["../catalog/catalog-export.tsx", "CatalogExport", "visit"],
    ["../catalog/catalog-import.tsx", "CatalogImport", "visit"],
    ["../employees/employees-screen.tsx", "EmployeesScreen", "access"],
    ["../finance/commercial-agreement.tsx", "CommercialAgreement", "access"],
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const entry = source.slice(source.indexOf("export default function " + name));
    assert.doesNotMatch(entry, /MerchantCapabilityScreen|Partial<ExportScope>|\b(?:visit|access|actorId|storeId)\?:|= \{\}\)/, file);
    assert.match(entry, new RegExp("\\b" + scope + "\\b"), file);
  }
  assert.equal(existsSync(new URL("../../components/merchant-capability-screen.tsx", import.meta.url)), false);
});

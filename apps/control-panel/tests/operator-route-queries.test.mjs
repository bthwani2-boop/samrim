import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCaptainInterestQuery } from "../src/features/captains/captain-interest-query.ts";
import { marketplaceOfferHref, parseCatalogTaxonomyQuery, parsePublicCatalogQuery, parsePublicVerticalQuery, parsePublishedOfferQuery, publishedOfferHref } from "../src/features/catalog/catalog-route-query.ts";
import { searchParamsToRouteQuery } from "../src/features/navigation/route-query.ts";
import { orderPreparationHref, parseOrderSelection } from "../src/features/operations/order-selection.ts";
import { parseStoreAvailabilityQuery } from "../src/features/operations/store-availability-query.ts";
import { parsePublicStoreBrowse, parsePublicStoreDetail, publicStoreDetailHref, publicStorePageHref } from "../src/features/stores/public-store-query.ts";
import { parsePublicationReviewScope } from "../src/features/stores/publication-review-query.ts";
import { parseOperatorHomeCity } from "../src/features/workspace/public-market-query.ts";

test("directory empty state and scoped filters round trip", () => {
  assert.deepEqual(parsePublicStoreBrowse({}), { city: "", query: "" });
  assert.deepEqual(parsePublicStoreBrowse({ city: undefined, vertical: "" }), { city: "", query: "" });
  assert.deepEqual(parsePublicStoreBrowse({ city: "sanaa", vertical: "" }), { city: "sanaa", query: "" });
  const scope = parsePublicStoreBrowse({ city: "sanaa", q: " \u0645\u062e\u0628\u0632 & + ", vertical: "grocery", cursor: "Ab_20" });
  assert.deepEqual(scope, { city: "sanaa", query: "\u0645\u062e\u0628\u0632 & +", vertical: "grocery", cursor: "Ab_20" });
  const url = new URL(publicStorePageHref(scope), "https://example.invalid");
  assert.equal(url.pathname, "/merchants/public-stores");
  assert.deepEqual(parsePublicStoreBrowse(Object.fromEntries(url.searchParams)), scope);
  assert.equal(publicStorePageHref({ city: "sanaa", query: "" }), "/merchants/public-stores?city=sanaa");
});

test("catalog offer links preserve exact scope and never switch destinations", () => {
  assert.deepEqual(parsePublishedOfferQuery({}), { storeId: "", query: "" });
  const scope = parsePublishedOfferQuery({ store: "market-sanaa", q: " tea & # ", cursor: "next_2" });
  assert.deepEqual(scope, { storeId: "market-sanaa", query: "tea & #", cursor: "next_2" });
  for (const route of ["/catalog", "/catalog/products"]) {
    const url = new URL(publishedOfferHref(scope, route), "https://example.invalid");
    assert.equal(url.pathname, route);
    assert.equal(url.hash, "");
    assert.deepEqual(parsePublishedOfferQuery(Object.fromEntries(url.searchParams)), scope);
  }
  assert.equal(publishedOfferHref({ storeId: "market-sanaa", query: "" }), "/catalog?store=market-sanaa");
});

test("all query boundaries reject malformed and non-own selectors", () => {
  for (const input of [null, [], 1, Object.create({ q: "test" }), { extra: "x" }, { [Symbol("key")]: "x" }]) {
    assert.equal(parsePublicStoreBrowse(input), null);
    assert.equal(parsePublishedOfferQuery(input), null);
    assert.equal(parsePublicStoreDetail("store-a", input), null);
  }
  for (const id of ["", "Sanaa", "../store", "a".repeat(65), ["a", "b"], "store?role=admin"]) {
    assert.equal(parsePublicStoreBrowse({ city: id }), null);
    assert.equal(parsePublishedOfferQuery({ store: id }), null);
    assert.equal(parsePublicStoreDetail(id, { city: "sanaa" }), null);
  }
  for (const vertical of ["GROCERY", " ", "../private", ["grocery", "pharmacy"]]) {
    assert.equal(parsePublicStoreBrowse({ city: "sanaa", vertical }), null);
  }
  assert.equal(parsePublicStoreBrowse({ q: "tea" }), null);
  assert.equal(parsePublishedOfferQuery({ cursor: "next" }), null);
  assert.equal(parsePublicStoreDetail("store-a", {}), null);
});

test("search uses code point bounds and owner Unicode whitespace, not JS trim", () => {
  for (const q of ["\uFEFFmarket", "market\uFEFF", "\u2003market\u2003", "\u0085market\u0085", "😀".repeat(80)]) {
    const expected = q.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    assert.equal(parsePublicStoreBrowse({ city: "sanaa", q }).query, expected);
    assert.equal(parsePublishedOfferQuery({ store: "store-a", q }).query, expected);
    assert.equal(parsePublicStoreDetail("store-a", { city: "sanaa", offerQ: q }).offerQuery, expected);
  }
  for (const q of [["a", "b"], "x".repeat(81), "😀".repeat(81), "\u0000", "\uD800", "\uDFFF"]) {
    assert.equal(parsePublicStoreBrowse({ city: "sanaa", q }), null);
    assert.equal(parsePublishedOfferQuery({ store: "store-a", q }), null);
    assert.equal(parsePublicStoreDetail("store-a", { city: "sanaa", offerQ: q }), null);
  }
});

test("bounded cursor is preserved and malformed continuation is refused", () => {
  for (const cursor of ["a", "Ab_12-9", "a".repeat(512)]) {
    assert.equal(parsePublicStoreBrowse({ city: "sanaa", cursor }).cursor, cursor);
    assert.equal(parsePublishedOfferQuery({ store: "store-a", cursor }).cursor, cursor);
  }
  for (const cursor of ["", ".", "a/b", "a=".repeat(2), "x".repeat(513), "a\n", "ع", ["a", "b"]]) {
    assert.equal(parsePublicStoreBrowse({ city: "sanaa", cursor }), null);
    assert.equal(parsePublishedOfferQuery({ store: "store-a", cursor }), null);
    assert.equal(parsePublicStoreDetail("store-a", { city: "sanaa", cursor }), null);
  }
});

test("Store detail preserves directory and offer filters independently", () => {
  const scope = parsePublicStoreDetail("market-sanaa", { city: "sanaa", vertical: "grocery", q: " market ", offerQ: " flour_% & ", cursor: "Ab_20" });
  assert.deepEqual(scope, { storeId: "market-sanaa", city: "sanaa", vertical: "grocery", query: "market", offerQuery: "flour_% &", cursor: "Ab_20" });
  const url = new URL(publicStoreDetailHref(scope.storeId, scope), "https://example.invalid");
  assert.equal(url.pathname, "/merchants/public-stores/market-sanaa");
  assert.deepEqual(parsePublicStoreDetail(scope.storeId, Object.fromEntries(url.searchParams)), scope);
  const back = new URL(publicStorePageHref({ city: scope.city, query: scope.query, vertical: scope.vertical }), "https://example.invalid");
  assert.equal(back.searchParams.get("q"), "market");
  assert.equal(back.searchParams.has("offerQ"), false);
  assert.equal(back.searchParams.has("cursor"), false);
  assert.equal(parsePublicStoreBrowse({ city: "sanaa", offerQ: "flour" }), null);
  assert.deepEqual(parsePublicStoreDetail("store-a", { city: "sanaa", offerQ: " " }), { storeId: "store-a", city: "sanaa", query: "" });
  assert.equal(publicStoreDetailHref("store-a", { city: "sanaa", query: "" }), "/merchants/public-stores/store-a?city=sanaa");
});

test("native HTML and URL admission enforce the same Unicode scalar boundary without truncation", async () => {
  const { publicSearchInputPattern } = await import("@bthwani/dsh");
  assert.equal(typeof publicSearchInputPattern, "string", "forms need the shared Unicode pattern");
  const nativePattern = new RegExp("^(?:" + publicSearchInputPattern + ")$", "v");
  const astral = String.fromCodePoint(0x1f600);
  for (const q of ["", "x".repeat(80), astral.repeat(80), astral.repeat(79) + "x", " \u0085market\u2003 ", "\uFEFFmarket", "\u2028", "\u2029"]) {
    assert.equal(nativePattern.test(q), true, JSON.stringify(q));
    assert.notEqual(parsePublicStoreBrowse({ city: "sanaa", q }), null);
    assert.notEqual(parsePublishedOfferQuery({ store: "store-a", q }), null);
    assert.notEqual(parsePublicStoreDetail("store-a", { city: "sanaa", offerQ: q }), null);
  }
  for (const q of ["x".repeat(81), astral.repeat(81), astral.repeat(80) + " ", "\uD800", "\uDFFF", "\u0000"]) {
    assert.equal(nativePattern.test(q), false, JSON.stringify(q));
    assert.equal(parsePublicStoreBrowse({ city: "sanaa", q }), null);
    assert.equal(parsePublishedOfferQuery({ store: "store-a", q }), null);
    assert.equal(parsePublicStoreDetail("store-a", { city: "sanaa", offerQ: q }), null);
  }
});

test("owner-admitted non-NUL control scalars retain exact public search scope", () => {
  for (const q of ["\tmarket\r", "a\u0001b", "a\u007fb", "\u0085market\u0085"]) {
    const expected = q.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    assert.equal(parsePublicStoreBrowse({ city: "sanaa", q })?.query, expected);
    assert.equal(parsePublishedOfferQuery({ store: "store-a", q })?.query, expected);
    assert.equal(parsePublicStoreDetail("store-a", { city: "sanaa", offerQ: q })?.offerQuery, expected);
  }
});

test("public market accepts an optional single canonical city selector", () => {
  for (const query of [{}, { city: undefined }, { city: "" }]) {
    assert.equal(parseOperatorHomeCity(query), "");
  }
  for (const city of ["sanaa", "city-123", "-", "x".repeat(64)]) {
    assert.equal(parseOperatorHomeCity({ city }), city);
  }
});

test("public market rejects ambiguous or unsafe city scope without coercion", () => {
  for (const city of ["Sanaa", " city ", "x".repeat(65), "../access", "sanaa?role=admin",
    ["sanaa", "aden"], ["sanaa"], "\u0000", "صنعاء"]) {
    assert.equal(parseOperatorHomeCity({ city }), null);
  }
  for (const key of ["actorId", "role", "origin", "cursor", "q"]) {
    assert.equal(parseOperatorHomeCity({ city: "sanaa", [key]: "foreign" }), null);
    assert.equal(parseOperatorHomeCity({ city: undefined, [key]: undefined }), null);
  }
});

test('market city admission rejects non-own, non-record and unrecognized selectors', () => {
  for (const input of [null, [], 1, Object.create({ city: 'sanaa' }),
    { city: 'sanaa', [Symbol('foreign')]: true },
    Object.defineProperty({ city: 'sanaa' }, 'foreign', { value: true })]) {
    assert.equal(parseOperatorHomeCity(input), null);
  }
  assert.equal(parseOperatorHomeCity(Object.assign(Object.create(null), { city: 'sanaa' })), 'sanaa');
});

test("catalog route admits exactly one of the published store picker or offer query domains", () => {
  assert.deepEqual(parsePublicCatalogQuery({}, "/catalog/products"), { kind: "stores", scope: { city: "", query: "" } });
  assert.deepEqual(parsePublicCatalogQuery({ city: "sanaa", storeQ: " tea ", storeCursor: "next_2" }, "/catalog/products"),
    { kind: "stores", scope: { city: "sanaa", query: "tea", cursor: "next_2" } });
  assert.deepEqual(parsePublicCatalogQuery({ city: ["sanaa", "aden"] }, "/catalog/products"), { kind: "stores", scope: null });
  assert.deepEqual(parsePublicCatalogQuery({ storeQ: "tea" }, "/catalog/products"), { kind: "stores", scope: null });
  assert.deepEqual(parsePublicCatalogQuery({ city: "sanaa", storeCursor: "." }, "/catalog/products"), { kind: "stores", scope: null });
  for (const route of ["/catalog", "/catalog/products"]) {
    assert.deepEqual(parsePublicCatalogQuery({ store: "market-sanaa", q: "tea", cursor: "next" }, route),
      { kind: "offers", scope: { storeId: "market-sanaa", query: "tea", cursor: "next" } });
    for (const params of [null, Object.create({ city: "sanaa" }), { city: "sanaa", store: "market-sanaa" },
      { city: "sanaa", [Symbol("foreign")]: true }, Object.defineProperty({ city: "sanaa" }, "q", { value: "foreign" })]) {
      assert.deepEqual(parsePublicCatalogQuery(params, route), { kind: "offers", scope: null });
    }
  }
  assert.deepEqual(parsePublicCatalogQuery({}, "/catalog"), { kind: "offers", scope: { storeId: "", query: "" } });
});

test("category pagination admits only its own city and cursor selectors", () => {
  assert.deepEqual(parsePublicVerticalQuery({}), { city: "", query: "" });
  assert.deepEqual(parsePublicVerticalQuery({ city: "sanaa", cursor: "next_2" }), { city: "sanaa", query: "", cursor: "next_2" });
  for (const params of [null, [], { cursor: "next" }, { city: "sanaa", q: "tea" },
    { city: "sanaa", vertical: "grocery" }, { city: "sanaa", cursor: "." }, Object.create({ city: "sanaa" }),
    Object.defineProperty({ city: "sanaa" }, "q", { value: "foreign" })]) {
    assert.equal(parsePublicVerticalQuery(params), null);
  }
});


test("catalog marketplace search is a separate exact city/vertical/query/cursor domain", () => {
  const scope = { city: "sanaa", vertical: "grocery", query: "دقيق & +", cursor: "page_2" };
  const params = { mode: "marketplace", city: "sanaa", vertical: "grocery", q: " دقيق & + ", cursor: "page_2" };
  for (const route of ["/catalog", "/catalog/products"]) {
    assert.deepEqual(parsePublicCatalogQuery(params, route), { kind: "marketplace", scope });
    const url = new URL(marketplaceOfferHref(scope, route), "https://example.invalid");
    assert.equal(url.pathname, route);
    assert.deepEqual(parsePublicCatalogQuery(Object.fromEntries(url.searchParams), route), { kind: "marketplace", scope });
    assert.deepEqual(parsePublicCatalogQuery({ mode: "marketplace" }, route), { kind: "marketplace", scope: { city: "", query: "" } });
    for (const bad of [{ ...params, store: "other" }, { ...params, storeQ: "x" }, { ...params, city: ["sanaa", "aden"] },
      { ...params, vertical: "../admin" }, { ...params, cursor: "." }, { mode: "marketplace", q: "x" },
      { mode: "marketplace", cursor: "next" }, { ...params, mode: ["marketplace", "marketplace"] }]) {
      assert.equal(parsePublicCatalogQuery(bad, route).scope, null);
    }
  }
});


test("taxonomy selects an owner vertical independently of city and public continuation", () => {
  assert.deepEqual(parseCatalogTaxonomyQuery({}), { vertical: "" });
  assert.deepEqual(parseCatalogTaxonomyQuery({verticalAfter:"food"}), {vertical:"",verticalAfter:"food"});
  for (const invalid of [{verticalAfter:"."},{verticalAfter:"food",vertical:"food"},{verticalAfter:"food",after:"leaf"},{verticalAfter:["food","retail"]},{verticalAfter:"food",city:"sanaa"}]) assert.equal(parseCatalogTaxonomyQuery(invalid),null);
  assert.deepEqual(parseCatalogTaxonomyQuery({ vertical: "food", after: "leaf" }), { vertical: "food", after: "leaf" });
  for (const invalid of [{ after: "leaf" }, { vertical: ["food", "other"] }, { vertical: "food", city: "sanaa" }, { vertical: "food", cursor: "leaf" }, { vertical: "food", after: "." }]) {
    assert.equal(parseCatalogTaxonomyQuery(invalid), null);
  }
});

test("admission accepts ordinary and null-prototype records with exact own data fields", () => {
  assert.equal(parseOperatorHomeCity({}), "");
  assert.equal(parseOperatorHomeCity({ city: "sanaa" }), "sanaa");
  assert.equal(parseOperatorHomeCity(Object.assign(Object.create(null), { city: "sanaa" })), "sanaa");
  assert.equal(parseOperatorHomeCity({ city: undefined }), "");
});

test("admission rejects foreign, inherited, hidden and accessor fields without reading getters", () => {
  let reads = 0;
  const invalid = [
    null, undefined, 2, "city", [], new Date(),
    Object.create({ city: "sanaa" }),
    { city: "sanaa", role: "foreign" },
    { city: "sanaa", [Symbol("role")]: "foreign" },
    Object.defineProperty({}, "city", { value: "sanaa" }),
    Object.defineProperty({}, "city", { enumerable: true, get() { reads++; return "sanaa"; } }),
  ];
  for (const input of invalid) assert.equal(parseOperatorHomeCity(input), null);
  assert.equal(reads, 0);
});

test("private Store, publication, public catalog and captain parsers reject ambiguous records", () => {
  for (const parse of [parseStoreAvailabilityQuery, parsePublicationReviewScope, parseCaptainInterestQuery]) {
    for (const input of [null, [], Object.create({ city: "sanaa", relation: "DIRECT" }), { [Symbol("role")]: "foreign" }]) {
      assert.equal(parse(input), null);
    }
  }
  assert.equal(parseStoreAvailabilityQuery({ storeId: "store-a", [Symbol("role")]: "foreign" }), null);
  assert.equal(parsePublicationReviewScope(Object.create({ city: "sanaa", relation: "DIRECT" })), null);
  assert.equal(parsePublicCatalogQuery(Object.defineProperty({}, "city", { value: "sanaa" }), "/catalog/products").scope, null);
  assert.equal(parseStoreAvailabilityQuery({ storeId: "store-a" }), "store-a");
  assert.deepEqual(parsePublicationReviewScope({ city: "sanaa", relation: "DIRECT" }), { city: "sanaa", relation: "DIRECT" });
});


test("every route parser consumes the admitted data snapshot, never the original getter or missing inherited field", () => {
  const examples = [
    [parseOperatorHomeCity, { city: "sanaa" }],
    [parseStoreAvailabilityQuery, { storeId: "store-a" }],
    [parsePublicationReviewScope, { city: "sanaa", relation: "DIRECT" }],
    [parseCaptainInterestQuery, { city: "sanaa", contacted: "false" }],
    [parsePublishedOfferQuery, { store: "store-a", q: "tea" }],
    [parsePublicVerticalQuery, { city: "sanaa", cursor: "next" }],
    [parseCatalogTaxonomyQuery, { vertical: "food" }],
    [params => parsePublicCatalogQuery(params, "/catalog/products"), { city: "sanaa" }],
    [params => parsePublicCatalogQuery(params, "/catalog"), { mode: "marketplace", city: "sanaa" }],
    [params => parsePublicCatalogQuery(params, "/catalog"), { store: "store-a" }],
    [parsePublicStoreBrowse, { city: "sanaa" }],
    [params => parsePublicStoreDetail("store-a", params), { city: "sanaa" }],
    [parseOrderSelection, { orderId: "order-00000000000000000000000000000001", storeId: "store-a" }],
    [params => orderPreparationHref("order-00000000000000000000000000000001", params), { storeId: "store-a" }],
  ];
  for (const [parse, fields] of examples) {
    let reads = 0;
    const substituted = new Proxy(fields, { get() { reads++; return "foreign"; } });
    assert.deepEqual(parse(substituted), parse(fields));
    assert.equal(reads, 0);
    const { proxy, revoke } = Proxy.revocable(fields, {});
    revoke();
    assert.deepEqual(parse(proxy), parse(null));
  }
});

test("searchParamsToRouteQuery uses a null-prototype frozen record and treats __proto__/constructor as own data keys", () => {
  const params = new URLSearchParams("__proto__=polluted&constructor=evil&toString=override&city=sanaa&tag=a&tag=b");
  const query = searchParamsToRouteQuery(params);
  assert.equal(Object.getPrototypeOf(query), null);
  assert.equal(Object.isFrozen(query), true);
  assert.equal(Object.hasOwn(query, "__proto__"), true);
  assert.equal(Object.getOwnPropertyDescriptor(query, "__proto__")?.value, "polluted");
  assert.equal(query.constructor, "evil");
  assert.equal(query.toString, "override");
  assert.equal(query.city, "sanaa");
  assert.deepEqual(query.tag, ["a", "b"]);
  // Downstream parsers reject __proto__ as an unknown key rather than mutating prototype.
  assert.equal(parsePublicStoreBrowse(searchParamsToRouteQuery(new URLSearchParams("city=sanaa&__proto__=x"))), null);
  assert.deepEqual(parsePublicStoreBrowse(searchParamsToRouteQuery(new URLSearchParams("city=sanaa"))), { city: "sanaa", query: "" });
});

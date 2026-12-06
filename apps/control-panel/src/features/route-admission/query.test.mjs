import assert from "node:assert/strict";
import test from "node:test";
import { parseCaptainInterestQuery } from "../captains/captain-interest-query.ts";
import { parseCatalogTaxonomyQuery, parsePublicCatalogQuery, parsePublicVerticalQuery, parsePublishedOfferQuery } from "../catalog/catalog-route-query.ts";
import { orderPreparationHref, parseOrderSelection } from "../operations/order-selection.ts";
import { parseStoreAvailabilityQuery } from "../operations/store-availability-query.ts";
import { parsePublicStoreBrowse, parsePublicStoreDetail } from "../stores/public-store-query.ts";
import { parsePublicationReviewScope } from "../stores/publication-review-query.ts";
import { parseOperatorHomeCity } from "../workspace/public-market-query.ts";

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

import assert from "node:assert/strict";
import test from "node:test";
import { parseCaptainInterestQuery } from "../captains/captain-interest-query.ts";
import { parsePublicCatalogQuery } from "../catalog/catalog-route-query.ts";
import { parseStoreAvailabilityQuery } from "../operations/store-availability-query.ts";
import { parsePublicationReviewScope } from "../stores/publication-review-query.ts";
import { admitsRouteQuery } from "./query.ts";

test("admission accepts ordinary and null-prototype records with exact own data fields", () => {
  assert.equal(admitsRouteQuery({}, ["city"]), true);
  assert.equal(admitsRouteQuery({ city: "sanaa" }, ["city"]), true);
  assert.equal(admitsRouteQuery(Object.assign(Object.create(null), { city: "sanaa" }), ["city"]), true);
  assert.equal(admitsRouteQuery({ city: undefined }, ["city"]), true);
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
  for (const input of invalid) assert.equal(admitsRouteQuery(input, ["city"]), false);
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

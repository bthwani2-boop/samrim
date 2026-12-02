import assert from "node:assert/strict";
import test from "node:test";
import {
  isReviewStoreInScope,
  parsePublicationReviewScope,
  publicationReviewHref,
} from "./publication-review-query.ts";

test("publication review distinguishes the unselected page from malformed and foreign query scope", () => {
  assert.deepEqual(parsePublicationReviewScope({}), { city: "", relation: "MARKETPLACE" });
  for (const input of [
    { city: "" }, { relation: "DIRECT" }, { after: "store-a" },
    { city: "sanaa" }, { city: "sanaa", relation: "OTHER" },
    { city: ["sanaa"], relation: "DIRECT" },
    { city: "sanaa", relation: ["DIRECT"] },
    { city: "sanaa", relation: "DIRECT", after: ["store-a"] },
    { city: "sanaa", relation: "DIRECT", actor: "foreign" },
    { city: "sanaa", relation: "DIRECT", after: "store-a" },
    { city: "sanaa", relation: "DIRECT", after: "aden.DIRECT.store-a" },
    { city: "sanaa", relation: "DIRECT", after: "sanaa.MARKETPLACE.store-a" },
    ...["", "A", "a/b", "a\n", "a".repeat(65)].flatMap(id => [
      { city: id, relation: "DIRECT" },
      { city: "sanaa", relation: "DIRECT", after: id },
    ]),
  ]) assert.equal(parsePublicationReviewScope(input), null, JSON.stringify(input));
});

test("publication review preserves exact relation and cursor and admits only candidate store IDs after the cursor", () => {
  const first = { city: "sanaa", relation: "MARKETPLACE" };
  const next = { city: "sanaa", relation: "DIRECT", after: "sanaa.DIRECT.store-b" };
  assert.deepEqual(parsePublicationReviewScope(first), first);
  assert.deepEqual(parsePublicationReviewScope(next), next);
  assert.deepEqual(parsePublicationReviewScope({ city: "a".repeat(64), relation: "DIRECT" }), { city: "a".repeat(64), relation: "DIRECT" });
  assert.equal(isReviewStoreInScope("store-a", first), true);
  assert.equal(isReviewStoreInScope("store-c", next), true);
  for (const id of ["store-a", "store-b", "", "STORE-C", "store/c", "store-c\n", "a".repeat(65)]) {
    assert.equal(isReviewStoreInScope(id, next), false, id);
  }
  assert.equal(isReviewStoreInScope("store-c", { city: "", relation: "MARKETPLACE" }), false);
});

test("review links round-trip the exact selected scope without losing the page cursor", () => {
  for (const scope of [
    { city: "sanaa", relation: "MARKETPLACE" },
    { city: "aden", relation: "DIRECT", after: "aden.DIRECT.store-a" },
  ]) {
    for (const storeId of [undefined, "store-b"]) {
      const url = new URL(publicationReviewHref(scope, storeId), "https://example.invalid");
      assert.equal(url.pathname, storeId ? "/merchants/stores/store-b" : "/merchants/joining");
      assert.deepEqual(parsePublicationReviewScope(Object.fromEntries(url.searchParams)), scope);
    }
  }
});

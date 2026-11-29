import assert from "node:assert/strict";
import { test } from "node:test";
import { parseStoreAvailabilityQuery } from "./store-availability-query.ts";

test("private operational inspection requires an explicit canonical Store filter or no filter", () => {
  assert.equal(parseStoreAvailabilityQuery({}), "");
  for (const storeId of ["market-sanaa", "-", "a".repeat(64)]) {
    assert.equal(parseStoreAvailabilityQuery({ storeId }), storeId);
  }
  for (const storeId of ["", undefined, "UPPER", "../secret", "a?".repeat(100), "a".repeat(65),
    " store", "store ", "متجر", "\u0000", ["a", "b"], ["a"]]) {
    assert.equal(parseStoreAvailabilityQuery({ storeId }), null);
  }
});

test("private inspection rejects any caller-supplied authority or additional selector", () => {
  for (const key of ["actorId", "role", "origin", "cursor", "storeID", "q"]) {
    assert.equal(parseStoreAvailabilityQuery({ storeId: "store-a", [key]: "foreign" }), null);
    assert.equal(parseStoreAvailabilityQuery({ [key]: undefined }), null);
  }
});

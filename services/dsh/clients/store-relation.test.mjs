import assert from "node:assert/strict";
import { test } from "node:test";
import { isStoreRelation } from "@bthwani/dsh";
import { isStoreRelation as ownerPredicate } from "./store-relation.ts";

test("the public SDK exposes the original Store relationship predicate without a relay", () => {
  assert.equal(isStoreRelation, ownerPredicate);
  assert.equal(isStoreRelation("DIRECT"), true);
  assert.equal(isStoreRelation("MARKETPLACE"), true);
  for (const invalid of [null, undefined, "", "direct", "DIRECT ", " MARKETPLACE", "BTHWANI_CAPTAIN", ["DIRECT"], { relation: "DIRECT" }, new String("DIRECT"), 1]) {
    assert.equal(isStoreRelation(invalid), false);
  }
});

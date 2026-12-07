import assert from "node:assert/strict";
import { test } from "node:test";
import { serviceCityLabel } from "./service-city-label.ts";

test("city labels preserve exact owner IDs without inherited object properties", () => {
  for (const [id, expected] of [["sanaa", "صنعاء"], ["aden", "عدن"], ["constructor", "constructor"], ["-", "-"]]) {
    assert.equal(serviceCityLabel(id), expected);
  }
});

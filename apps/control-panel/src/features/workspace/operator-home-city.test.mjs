import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOperatorHomeCity } from "./operator-home-city.ts";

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

import assert from "node:assert/strict";
import { test } from "node:test";
import { isPublicId, normalizePublicSearch } from "@bthwani/dsh";
import { capturePublicSearchDraft, normalizeBrowseId, publicVerticalLabel, readStoreBrowseScope } from "./store-browse.ts";

const readReturnScope = (...args) => readStoreBrowseScope(...args).scope;

test("city scope is normalized but never asserts serviceability", () => {
  assert.equal(normalizeBrowseId(" SANAA "), "sanaa");
  assert.equal(normalizeBrowseId("sanaa-1"), "sanaa-1");
  for (const city of ["", "../sanaa", "sanaa/other", "صنعاء", "a".repeat(65)]) {
    assert.equal(normalizeBrowseId(city), "");
  }
});

test("Store links restore only bounded city and search text", () => {
  assert.deepEqual(readReturnScope({ city: " ADEN ", q: " مخبز " }, "sanaa"), { city: "aden", q: "مخبز" });
  assert.deepEqual(readReturnScope({ city: "https://elsewhere.test", q: "�".repeat(81) }, "sanaa"), { city: "sanaa", q: "" });
  assert.deepEqual(readReturnScope({ city: ["aden", "sanaa"], q: ["first", "second"] }, "sanaa"), { city: "sanaa", q: "" });
  assert.equal(readReturnScope({ q: "�".repeat(80) }, "sanaa").q, "�".repeat(80));
  assert.equal(readReturnScope({ vertical: " GROCERY " }, "sanaa").vertical, "grocery");
  for (const unsafe of ["../grocery", "صيدليات", "a".repeat(65)]) {
    assert.equal(readReturnScope({ vertical: unsafe }, "sanaa").vertical, undefined);
  }
});

test("route search validates raw scalar length before owner-compatible whitespace normalization", () => {
  const q = "a".repeat(80);
  for (const invalid of [q.concat(" "), "\u0085".concat(q), "\u0000", "\ud800"]) {
    assert.equal(readReturnScope({ q: invalid }, "sanaa").q, "");
  }
  assert.equal(readReturnScope({ q: "\u0085مخبز\u0085" }, "sanaa").q, "مخبز");
  assert.equal(readReturnScope({ q: "\ufeffمخبز\ufeff" }, "sanaa").q, "\ufeffمخبز\ufeff");
});

test("public search preserves literal Unicode, validates raw input, and trims exactly Unicode White_Space", () => {
  const whitespace = "\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
  for (const scalar of whitespace) assert.equal(normalizePublicSearch(scalar.concat("مخبز", scalar)), "مخبز");
  assert.equal(normalizePublicSearch(whitespace), "");
  assert.equal(normalizePublicSearch("a\u0085b"), "a\u0085b");
  assert.equal(normalizePublicSearch("\u180e\u200b\ufeff"), "\u180e\u200b\ufeff");
  assert.equal(normalizePublicSearch("�".repeat(80)), "�".repeat(80));
  for (const value of [null, undefined, ["a"], "�".repeat(81), "bad\u0000query", "\ud800", "\udfff", "a".repeat(80).concat(" ")]) {
    assert.equal(normalizePublicSearch(value), null);
  }
  assert.equal(capturePublicSearchDraft("�".repeat(80)), "�".repeat(80));
  assert.equal(capturePublicSearchDraft("�".repeat(100)), "�".repeat(81));
  assert.equal(normalizePublicSearch(capturePublicSearchDraft("�".repeat(100))), null);
});

test("Store identifiers use owner admission without coercion", () => {
  for (const value of ["store-a", "-", "a".repeat(64)]) assert.equal(isPublicId(value), true);
  for (const value of ["", "../store", "Store-A", "a".repeat(65), null, ["store-a"]]) {
    assert.equal(isPublicId(value), false);
  }
  assert.equal(normalizePublicSearch("�".repeat(81)), null);
  assert.equal(normalizePublicSearch("�".repeat(80)), "�".repeat(80));
});

test("all admitted owner city and vertical IDs survive route restoration", () => {
  for (const id of ["-", "-aden", "constructor", "a".repeat(64)]) {
    assert.equal(isPublicId(id), true);
    assert.equal(normalizeBrowseId(id), id);
    assert.deepEqual(readReturnScope({ city: id, vertical: id }, "sanaa"), {
      city: id, vertical: id, q: "",
    });
  }
});
test("public vertical labels preserve exact owner IDs without inherited object properties", () => {
  for (const [id, expected] of [["grocery", "المقاضي"], ["restaurant", "المطاعم"], ["pharmacy", "الصيدليات"], ["constructor", "constructor"], ["-aden", "-aden"], ["bakery", "bakery"]]) {
    assert.equal(publicVerticalLabel(id), expected);
  }
});


test("marketplace Offer search mode survives return navigation without coercion", () => {
  assert.deepEqual(readReturnScope({ city: "aden", q: "flour", vertical: "grocery", mode: "offers" }, "sanaa"),
    { city: "aden", q: "flour", vertical: "grocery", mode: "offers" });
  for (const mode of [undefined, "stores", "OFFERS", ["offers"]]) {
    assert.equal(readReturnScope({ mode }, "sanaa").mode, undefined);
  }
});

test("directory route admission distinguishes an invalid search from an explicitly empty search", () => {
  for (const mode of [undefined, "stores", "offers"]) {
    for (const invalid of ["ب".repeat(81), "a".repeat(80) + " ", "\u0000", "\ud800", ["first", "second"], ["single"]]) {
      const route = readStoreBrowseScope({ city: "aden", vertical: "grocery", q: invalid, mode }, "sanaa");
      assert.equal(route.searchRejected, true);
      assert.deepEqual(route.scope, { city: "aden", vertical: "grocery", ...(mode === "offers" ? { mode } : {}), q: "" });
    }
    for (const query of [undefined, "", " ", "ب".repeat(80), " مخبز "]) {
      const route = readStoreBrowseScope({ q: query, mode }, "sanaa");
      assert.equal(route.searchRejected, false);
      assert.equal(route.scope.q, normalizePublicSearch(query ?? ""));
    }
  }
});

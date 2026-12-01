import assert from "node:assert/strict";
import { test } from "node:test";
import { captainInterestHref, captainInterestSearch, parseCaptainInterestQuery } from "./captain-interest-query.ts";

test("registration URL state accepts exactly the owner filter domain", () => {
  assert.deepEqual(parseCaptainInterestQuery({}), { limit: 20 });
  assert.deepEqual(parseCaptainInterestQuery({ city: "😀".repeat(41) }), { limit: 20, city: "😀".repeat(41) });
  for (const query of [
    null, [], Object.create({ city: "Sanaa" }), { actorId: "forged" },
    { city: "😀" }, { city: "😀".repeat(81) }, { city: " Sanaa" }, { city: "\ufeffSanaa" },
    { city: "A\ud800" }, { city: ["Sanaa", "Aden"] }, { vehicle: "OTHER" },
    { contacted: "1" }, { before: "0" }, { before: "01" }, { before: "13\n" },
    { before: "9007199254740992" }, { before: ["13", "14"] }, { limit: "20" },
  ]) assert.equal(parseCaptainInterestQuery(query), null);
});

test("search, first page and pagination preserve the admitted scope", () => {
  const path = "/captains/registrations";
  assert.equal(captainInterestSearch(" \u00a0Sanaa ", "MOTORCYCLE", "false"),
    path + "?city=Sanaa&vehicle=MOTORCYCLE&contacted=false");
  assert.equal(captainInterestSearch("", "", ""), path);
  assert.equal(captainInterestSearch("😀", "", ""), null);
  assert.equal(captainInterestSearch("\ufeffSanaa", "", ""), null);
  assert.equal(captainInterestSearch("Sanaa", "OTHER", ""), null);
  assert.equal(captainInterestSearch("Sanaa", "", "1"), null);
  const filter = parseCaptainInterestQuery({ city: "Sanaa", before: "14", contacted: "false" });
  assert.equal(captainInterestHref(filter), path + "?city=Sanaa&contacted=false");
  assert.equal(captainInterestHref(filter, 13), path + "?before=13&city=Sanaa&contacted=false");
  const city = "😀".repeat(80);
  const longTarget = captainInterestHref({ city, contacted: false, vehicle: "MOTORCYCLE" }, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(parseCaptainInterestQuery(Object.fromEntries(new URL(longTarget, "https://example.invalid").searchParams)), { limit: 20, city, contacted: false, vehicle: "MOTORCYCLE", before: Number.MAX_SAFE_INTEGER });
  assert.equal(captainInterestHref({ city: "😀" }), null);
  const target = captainInterestHref(filter, 13);
  assert.deepEqual(parseCaptainInterestQuery(Object.fromEntries(new URL(target, "https://example.invalid").searchParams)),
    { limit: 20, before: 13, city: "Sanaa", contacted: false });
});

test("large invalid city input is rejected without quadratic preprocessing", () => {
  const city = `A${" ".repeat(100_000)}B`;
  const start = performance.now();
  assert.equal(captainInterestSearch(city, "", ""), null);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2500, `city preprocessing took ${elapsed}ms`);
});

test("search normalizes owner Unicode edge whitespace only", () => {
  const route = "/captains/registrations";
  const whitespace = "\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
  assert.equal(captainInterestSearch(whitespace.repeat(50), "", ""), route);
  const city = "صنعاء\u2003اليمن";
  const target = captainInterestSearch(whitespace + city + whitespace, "MOTORCYCLE", "false");
  assert.deepEqual(parseCaptainInterestQuery(Object.fromEntries(new URL(target, "https://example.invalid").searchParams)), {
    limit: 20, city, vehicle: "MOTORCYCLE", contacted: false,
  });
  for (const invalid of ["\ufeff", "\ud800", "\u200b", "\u0000"]) {
    assert.equal(captainInterestSearch(whitespace + city + invalid + whitespace, "", ""), null);
  }
  assert.equal(parseCaptainInterestQuery({ city: whitespace + city }), null);
});

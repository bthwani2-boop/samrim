import assert from "node:assert/strict";
import { test } from "node:test";
import { mergePublicPage } from "./public-page.ts";

const key = item => item.id;
const item = id => Object.freeze({ id });
const page = (ids, revision = 3, nextCursor) => Object.freeze({
  items: Object.freeze(ids.map(item)),
  revision,
  ...(nextCursor === undefined ? {} : { nextCursor }),
});

test("first page and same-revision continuations preserve owner order without mutating inputs", () => {
  const first = page(["a", "b"], 3, "next");
  const initial = Object.freeze([]);
  const current = mergePublicPage(initial, undefined, undefined, first, key);
  assert.deepEqual(current, first.items);
  assert.notEqual(current, first.items);
  assert.deepEqual(initial, []);
  Object.freeze(current);
  const second = page(["c", "d"], 3, "last");
  const merged = mergePublicPage(current, 3, "next", second, key);
  assert.deepEqual(merged, [...first.items, ...second.items]);
  assert.deepEqual(current, first.items);
  assert.deepEqual(mergePublicPage(merged, 3, "last", page([]), key), merged);
});

test("a changed or missing revision and a repeated cursor reject the entire continuation", () => {
  const current = Object.freeze([item("a")]);
  for (const [revision, continuation] of [
    [3, page(["b"], 4, "last")],
    [undefined, page(["b"], 3, "last")],
    [3, page(["b"], 3, "next")],
  ]) {
    assert.equal(mergePublicPage(current, revision, "next", continuation, key), null);
    assert.deepEqual(current, [item("a")]);
  }
});

test("duplicate identifiers within a page or across pages never publish a partial merge", () => {
  assert.equal(mergePublicPage([], undefined, undefined, page(["a", "a"]), key), null);
  const current = Object.freeze([item("a"), item("b")]);
  for (const ids of [["c", "a"], ["c", "c"], ["b"]]) {
    assert.equal(mergePublicPage(current, 3, "next", page(ids), key), null);
    assert.deepEqual(current, [item("a"), item("b")]);
  }
  // The same shared rule also admits a valid directory of scalar city IDs.
  assert.deepEqual(mergePublicPage(["sanaa"], 3, "next", {
    items: ["aden"], revision: 3,
  }, id => id), ["sanaa", "aden"]);
});

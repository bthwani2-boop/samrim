import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { createPublicPageAccess, mergePublicPage, publicFailureCode, retainsPublicContinuation } from "./public-page-access.ts";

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
test("untyped errors cannot retain an owner snapshot", () => {
  for (const code of ["OWNER_UNAVAILABLE", "OWNER_NETWORK_UNAVAILABLE", "NOT_FOUND", "STALE_CURSOR"]) {
    assert.equal(publicFailureCode(new Error(code)), "UNKNOWN");
    assert.equal(retainsPublicContinuation(publicFailureCode(new Error(code))), false);
  }
});
test("only classified SDK outage codes retain the verified continuation", () => {
  for (const [status, code, retain] of [
    [0, "OWNER_NETWORK_UNAVAILABLE", true],
    [503, "OWNER_UNAVAILABLE", true],
    [404, "NOT_FOUND", false],
    [409, "STALE_CURSOR", false],
    [502, "OWNER_RESPONSE_INVALID", false],
  ]) {
    assert.equal(publicFailureCode(new DshPublicError(status, code)), code);
    assert.equal(retainsPublicContinuation(code), retain);
  }
  for (const reason of [null, undefined, "OWNER_UNAVAILABLE", { code: "OWNER_UNAVAILABLE" }]) {
    assert.equal(publicFailureCode(reason), "UNKNOWN");
  }
});

function fixture() {
  const calls = [];
  const read = (signal, cursor) => {
    const pending = Promise.withResolvers();
    calls.push({ signal, cursor, ...pending });
    return pending.promise;
  };
  const owner = createPublicPageAccess({
    first: signal => read(signal),
    next: (cursor, signal) => read(signal, cursor),
    key,
  });
  return { owner, calls };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("scope retirement immediately aborts owner reads and rejects stale callbacks and replies", async () => {
  const { owner, calls } = fixture();
  const ssr = owner.getServerSnapshot();
  assert.equal(owner.getSnapshot(), ssr);
  assert.equal(owner.getSnapshot(), owner.getSnapshot());
  owner.refresh(ssr);
  assert.equal(calls.length, 0);
  const close = owner.open();
  const loading = owner.getSnapshot();
  assert.notEqual(loading, ssr);
  owner.refresh(loading);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve(page(["obsolete"]));
  await flush();
  assert.equal(owner.getSnapshot().loading, true);
  calls[1].resolve(page(["current"], 3, "next"));
  await flush();
  const current = owner.getSnapshot();
  assert.deepEqual(current.items, [item("current")]);
  owner.more(current);
  assert.equal(calls.length, 3);
  owner.more(current);
  owner.refresh(current);
  assert.equal(calls.length, 3);
  close();
  assert.equal(calls[2].signal.aborted, true);
  calls[2].resolve(page(["late"]));
  await flush();
  assert.deepEqual(owner.getSnapshot().items, []);
  owner.more(current);
  owner.refresh(current);
  assert.equal(calls.length, 3);
  const closeNew = owner.open();
  close();
  assert.equal(calls[3].signal.aborted, false);
  calls[3].resolve(page(["new"]));
  await flush();
  assert.deepEqual(owner.getSnapshot().items, [item("new")]);
  closeNew();
});

test("only a current, unconsumed continuation can publish the same-revision owner page", async () => {
  const { owner, calls } = fixture();
  const close = owner.open();
  calls[0].resolve(page(["a"], 3, "next"));
  await flush();
  const first = owner.getSnapshot();
  owner.more(first);
  assert.equal(calls[1].cursor, "next");
  calls[1].resolve(page(["b"], 3, "last"));
  await flush();
  const merged = owner.getSnapshot();
  assert.deepEqual(merged.items, [item("a"), item("b")]);
  assert.ok(Object.isFrozen(merged.items));
  owner.more(first);
  assert.equal(calls.length, 2);
  owner.more(merged);
  calls[2].resolve(page(["c"], 4));
  await flush();
  assert.deepEqual(owner.getSnapshot().items, []);
  assert.equal(owner.getSnapshot().nextCursor, undefined);
  assert.equal(owner.getSnapshot().error, "STALE_CURSOR");
  close();
});

test("Store Offer continuation recovery retains only explicitly authorized temporary snapshots", async () => {
  const store = Object.freeze({ id: "store-1" });
  for (const reason of [
    new DshPublicError(404, "NOT_FOUND"),
    new DshPublicError(503, "OWNER_UNAVAILABLE"),
    new DshPublicError(0, "OWNER_NETWORK_UNAVAILABLE"),
    new DshPublicError(409, "STALE_CURSOR"),
    new DshPublicError(400, "INVALID_CURSOR"),
    new DshPublicError(502, "OWNER_RESPONSE_INVALID"),
    new DshPublicError(400, "INVALID_REQUEST"),
    new DshPublicError(0, "OWNER_RESPONSE_STALE"),
    new Error("OWNER_UNAVAILABLE"), new Error("OWNER_NETWORK_UNAVAILABLE"), null,
  ]) {
    const { owner, calls } = fixture();
    const close = owner.open();
    calls[0].resolve({ ...page(["a"], 3, "next"), context: store });
    await flush();
    const prior = owner.getSnapshot();
    owner.more(prior);
    calls[1].reject(reason);
    await flush();
    const result = owner.getSnapshot();
    const code = publicFailureCode(reason);
    assert.equal(result.error, code);
    assert.equal(result.loadingMore, false);
    assert.equal(result.context, code === "NOT_FOUND" ? undefined : store);
    if (retainsPublicContinuation(code)) {
      assert.deepEqual(result.items, prior.items);
      assert.equal(result.nextCursor, "next");
      assert.equal(result.revision, 3);
      owner.more(result);
      assert.equal(calls[2].cursor, "next");
    } else {
      assert.deepEqual(result.items, []);
      assert.equal(result.nextCursor, undefined);
      assert.equal(result.revision, undefined);
      owner.more(result);
      assert.equal(calls.length, 2);
    }
    close();
  }
});

test("fatal first-read failure aborts sibling reads; verified partial Store receipt is distinct", async () => {
  const { owner, calls } = fixture();
  const close = owner.open();
  calls[0].reject(new DshPublicError(404, "NOT_FOUND"));
  await flush();
  assert.equal(calls[0].signal.aborted, true);
  const denied = owner.getSnapshot();
  assert.equal(denied.error, "NOT_FOUND");
  assert.equal(denied.context, undefined);
  owner.refresh(denied);
  const store = { id: "store-1" };
  calls[1].resolve({ context: store, items: [], error: "OWNER_NETWORK_UNAVAILABLE" });
  await flush();
  assert.equal(owner.getSnapshot().context, store);
  assert.equal(owner.getSnapshot().error, "OWNER_NETWORK_UNAVAILABLE");
  close();
});

test("a cursor cycle invalidates the whole public directory even when every row is new", async () => {
  const { owner, calls } = fixture();
  const close = owner.open();
  calls[0].resolve(page(["a"], 3, "cursor-a")); await flush();
  owner.more(owner.getSnapshot());
  calls[1].resolve(page(["b"], 3, "cursor-b")); await flush();
  owner.more(owner.getSnapshot());
  calls[2].resolve(page(["c"], 3, "cursor-a")); await flush();
  assert.equal(owner.getSnapshot().error, "STALE_CURSOR");
  assert.deepEqual(owner.getSnapshot().items, []);
  assert.equal(owner.getSnapshot().nextCursor, undefined);
  owner.more(owner.getSnapshot()); assert.equal(calls.length, 3);
  owner.refresh(owner.getSnapshot());
  calls[3].resolve(page(["new"], 3, "cursor-a")); await flush();
  assert.deepEqual(owner.getSnapshot().items, [item("new")]);
  assert.equal(owner.getSnapshot().nextCursor, "cursor-a");
  close();
});

test("initial pages and continuations use the same duplicate admission boundary", async () => {
  const { owner, calls } = fixture();
  const close = owner.open();
  calls[0].resolve(page(["a", "a"], 3, "next")); await flush();
  assert.equal(owner.getSnapshot().error, "OWNER_RESPONSE_INVALID");
  assert.deepEqual(owner.getSnapshot().items, []);
  owner.more(owner.getSnapshot()); assert.equal(calls.length, 1);
  close();
});

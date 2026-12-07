import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { createPublicPageAccess, publicFailureCode, retainsPublicContinuation } from "./public-page-access.ts";

const key = item => item.id;
const item = id => Object.freeze({ id });
const page = (ids, revision = 3, nextCursor) => Object.freeze({
  items: Object.freeze(ids.map(item)),
  revision,
  ...(nextCursor === undefined ? {} : { nextCursor }),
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

test("a retired failure cannot replace a newer synchronous failure during abort notification", async () => {
  const first = Promise.withResolvers();
  let calls = 0;
  const owner = createPublicPageAccess({
    first(signal) {
      if (++calls === 1) {
        signal.addEventListener("abort", () => owner.refresh(owner.getSnapshot()), { once: true });
        return first.promise;
      }
      throw new DshPublicError(404, "NOT_FOUND");
    },
    next: () => Promise.resolve(page([])),
    key,
  });
  const close = owner.open();
  try {
    first.reject(new DshPublicError(503, "OWNER_UNAVAILABLE"));
    await flush();
    assert.equal(calls, 2);
    assert.equal(owner.getSnapshot().error, "NOT_FOUND");
    assert.deepEqual(owner.getSnapshot().items, []);
  } finally { close(); }
});


test("reentrant continuation rejection cannot displace the newest refresh outcome", async () => {
  const continuation = Promise.withResolvers();
  let firstReads = 0;
  let continuations = 0;
  const owner = createPublicPageAccess({
    first() {
      if (++firstReads === 1) return Promise.resolve(page(["first"], 3, "next"));
      throw new DshPublicError(404, "NOT_FOUND");
    },
    next(_cursor, signal) {
      continuations++;
      signal.addEventListener("abort", () => owner.refresh(owner.getSnapshot()), { once: true });
      return continuation.promise;
    },
    key,
  });
  const close = owner.open();
  try {
    await flush();
    owner.more(owner.getSnapshot());
    continuation.reject(new DshPublicError(503, "OWNER_UNAVAILABLE"));
    await flush();
    assert.equal(firstReads, 2);
    assert.equal(continuations, 1);
    assert.equal(owner.getSnapshot().error, "NOT_FOUND");
    assert.deepEqual(owner.getSnapshot().items, []);
    assert.equal(owner.getSnapshot().nextCursor, undefined);
  } finally { close(); }
});

test("a successor opened by abort notification exclusively owns its projection", async () => {
  const first = Promise.withResolvers();
  let reads = 0;
  let closeReplacement;
  const owner = createPublicPageAccess({
    first(signal) {
      if (++reads === 1) {
        signal.addEventListener("abort", () => { closeReplacement = owner.open(); }, { once: true });
        return first.promise;
      }
      return Promise.resolve(page(["replacement"]));
    },
    next: () => Promise.resolve(page([])),
    key,
  });
  const close = owner.open();
  try {
    first.reject(new DshPublicError(503, "OWNER_UNAVAILABLE"));
    await flush();
    assert.equal(reads, 2);
    assert.deepEqual(owner.getSnapshot().items, [item("replacement")]);
    close();
    assert.deepEqual(owner.getSnapshot().items, [item("replacement")]);
  } finally { close(); closeReplacement?.(); }
});

test("refresh during loading notification prevents the superseded request from dispatching", async () => {
  const { owner, calls } = fixture();
  let once = true;
  const unsubscribe = owner.subscribe(() => {
    if (once) {
      once = false;
      owner.refresh(owner.getSnapshot());
    }
  });
  const close = owner.open();
  try {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].signal.aborted, false);
    calls[0].resolve(page(["current"]));
    await flush();
    assert.deepEqual(owner.getSnapshot().items, [item("current")]);
  } finally { unsubscribe(); close(); }
});

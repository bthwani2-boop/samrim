import assert from "node:assert/strict";
import { test } from "node:test";
import { runCatalogRead } from "./catalog-read.ts";

const page = { actorId: "merchant-a", storeId: "store-a", items: [] };
const readPage = (scope, signal) => scope.read("store-a", "merchant-a", signal, { limit: 1 });

test("the completed read scope is retired even though delivery retains its caller signal", async () => {
  const controller = new AbortController();
  let saved, calls = 0;
  const value = await runCatalogRead(controller, async () => { calls++; return page; }, async scope => {
    saved = scope;
    return readPage(scope, controller.signal);
  });
  assert.equal(value, page);
  assert.equal(controller.signal.aborted, false);
  assert.throws(saved.check, /CATALOG_READ_RETIRED/);
  await assert.rejects(readPage(saved, controller.signal), /CATALOG_READ_RETIRED/);
  assert.equal(calls, 1);
});

test("a foreign transport signal or swallowed owner failure cannot produce a successful review", async () => {
  for (const mode of ["foreign", "refused"]) {
    const controller = new AbortController();
    const other = new AbortController();
    const refused = Error("owner refused");
    let calls = 0;
    await assert.rejects(runCatalogRead(controller, async (_store, _actor, signal) => {
      calls++;
      assert.equal(signal, controller.signal);
      throw refused;
    }, async scope => {
      try { await readPage(scope, mode === "foreign" ? other.signal : controller.signal); } catch {}
      return "not a verified review";
    }), mode === "foreign" ? /CATALOG_READ_SCOPE/ : error => error === refused);
    assert.equal(calls, mode === "foreign" ? 0 : 1);
  }
});

test("returning with an in-flight owner read rejects the review and retires its actual signal", async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let pending, calls = 0;
  const review = runCatalogRead(controller, async (_store, _actor, signal) => {
    calls++;
    assert.equal(signal, controller.signal);
    entered.resolve();
    return gate.promise;
  }, async scope => {
    pending = readPage(scope, controller.signal);
    await entered.promise;
    return "partial";
  });
  await assert.rejects(review, /CATALOG_READ_INCOMPLETE/);
  assert.equal(controller.signal.aborted, true);
  gate.resolve(page);
  await assert.rejects(pending, /CATALOG_READ_RETIRED/);
  assert.equal(calls, 1);
});

test("a concurrent or re-entrant read cannot admit a second owner request or a partial result", async () => {
  const controller = new AbortController();
  let calls = 0, scope, nested;
  const review = runCatalogRead(controller, async () => {
    calls++;
    nested = readPage(scope, controller.signal);
    await assert.rejects(nested, /CATALOG_READ_INCOMPLETE/);
    return page;
  }, async admitted => {
    scope = admitted;
    await assert.rejects(readPage(scope, controller.signal), /CATALOG_READ_INCOMPLETE/);
    return "partial";
  });
  await assert.rejects(review, /CATALOG_READ_INCOMPLETE/);
  assert.equal(calls, 1);
});

test("catalog traversal consumes the original monotonic deadline and retires on invalid time", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const initial of [NaN, Infinity, -1]) {
    now = initial;
    const controller = new AbortController();
    await assert.rejects(runCatalogRead(controller, async () => assert.fail("unexpected owner dispatch"),
      () => assert.fail("invalid clock admitted task")), /CATALOG_READ_TIMEOUT/);
    assert.equal(controller.signal.aborted, true);
  }
  for (const end of [99, NaN, Infinity, 120100]) {
    now = 100;
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(runCatalogRead(controller, async () => {
      calls++;
      now = end;
      return page;
    }, scope => readPage(scope, controller.signal)), /CATALOG_READ_TIMEOUT/);
    assert.equal(calls, 1);
    assert.equal(controller.signal.aborted, true);
  }
  now = 100;
  const controller = new AbortController();
  const result = await runCatalogRead(controller, async () => {
    now = 120099;
    return page;
  }, scope => readPage(scope, controller.signal));
  assert.equal(result, page);
  assert.equal(controller.signal.aborted, false);
});

test("catalog read final handoff cannot publish after its original lifetime is invalidated", async t => {
  for (const invalidation of ["elapsed", "rollback", "nonfinite", "cancelled"]) {
    await t.test(invalidation, async t => {
      let now = 100, saved;
      const controller = new AbortController();
      t.mock.method(performance, "now", () => now);
      const remove = controller.signal.removeEventListener.bind(controller.signal);
      t.mock.method(controller.signal, "removeEventListener", (...args) => {
        remove(...args);
        if (invalidation === "cancelled") controller.abort();
        else now = invalidation === "elapsed" ? 120100 : invalidation === "rollback" ? 99 : NaN;
      });
      await assert.rejects(runCatalogRead(controller, async () => page, scope => {
        saved = scope;
        return readPage(scope, controller.signal);
      }), invalidation === "cancelled" ? { name: "AbortError" } : /CATALOG_READ_TIMEOUT/);
      assert.equal(controller.signal.aborted, true);
      assert.throws(saved.check, /CATALOG_READ_RETIRED/);
    });
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createFavoriteStoresView, emptyFavoriteStoresView } from "./favorite-stores-view.ts";

const now = Date.parse("2026-12-01T00:00:00Z");
const actor = "synthetic-a";
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const settle = () => new Promise(resolve => setImmediate(resolve));
const detail = (favorite = true, expiresAt = now + 60000) =>
  ({ value: { actorId: actor, storeId: "store-a", favorite }, expiresAt });
const page = (ids, nextCursor, expiresAt = now + 60000) =>
  ({ value: { actorId: actor, storeIds: ids, ...(nextCursor ? { nextCursor } : {}) }, expiresAt });
const session = (expiresAt = now + 60000, actorId = actor) =>
  ({ actorId, sessionExpiresAt: new Date(expiresAt).toISOString() });

function harness(t, storeId, overrides = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  let active = false;
  let observer;
  const states = [], reads = [], writes = [], verifications = [];
  const owner = createFavoriteStoresView({
    storeId, active: () => active,
    readDetail: async (signal, id) => { reads.push({ signal, id }); return detail(); },
    readPage: async (signal, expected, after) => { reads.push({ signal, expected, after }); return page(["store-a"], "store-a"); },
    readPublic: async ids => ids.map(id => ({ id, name: id })),
    verify: async (signal, expected) => { verifications.push({ signal, expected }); return session(); },
    write: async (signal, expected, id, favorite) => { writes.push({ signal, expected, id, favorite }); return detail(favorite); },
    ...overrides,
  }, view => { states.push(view); observer?.(view); });
  t.after(owner.stop);
  return { owner, states, reads, writes, verifications, state: () => states.at(-1) ?? emptyFavoriteStoresView,
    observe(callback) { observer = callback; },
    visible(value) { active = value; owner.sync(); },
    tick(ms) { t.mock.timers.tick(ms); },
  };
}

test("unfocused or hidden entry performs no read; foreground sync is single and cleanup retires private data", async t => {
  const h = harness(t, "store-a");
  h.owner.sync();
  h.owner.refresh();
  assert.equal(h.reads.length, 0);
  h.visible(true);
  h.owner.sync();
  await settle();
  assert.equal(h.reads.length, 1);
  assert.equal(h.state().view.favorite, true);
  const old = h.state().view;
  h.visible(false);
  assert.equal(h.reads[0].signal.aborted, true);
  assert.deepEqual(h.state(), emptyFavoriteStoresView);
  await h.owner.change(old, "store-a", false);
  assert.equal(h.writes.length, 0);
  h.visible(true);
  await settle();
  assert.equal(h.reads.length, 2);
  h.owner.stop();
  h.owner.refresh();
  h.tick(120000);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.state(), emptyFavoriteStoresView);
});

test("retired foreground entry cannot dispatch its first read after publication", async t => {
  const h = harness(t, "store-a");
  h.observe(() => { h.observe(undefined); h.visible(false); });
  h.visible(true);
  await settle();
  assert.equal(h.reads.length, 0);
  assert.deepEqual(h.state(), emptyFavoriteStoresView);
});

test("retired or expired action cannot dispatch after busy publication", async t => {
  const h = harness(t, "store-a");
  h.visible(true);
  await settle();
  h.observe(state => {
    if (state.busy) { h.observe(undefined); h.visible(false); }
  });
  await h.owner.change(h.state().view, "store-a", false);
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.state(), emptyFavoriteStoresView);
  h.visible(true);
  await settle();
  const original = h.state().view;
  h.observe(state => {
    if (state.busy) { h.observe(undefined); t.mock.timers.setTime(original.expiresAt); }
  });
  await h.owner.change(original, "store-a", false);
  assert.equal(h.writes.length, 0);
  assert.equal(h.state().view, null);
  assert.equal(h.state().busy, false);
});

test("expired page cannot dispatch public detail or identity readback", async t => {
  const pending = deferred();
  let publicCalls = 0;
  const h = harness(t, undefined, {
    readPublic: () => { publicCalls++; return pending.promise; },
  });
  h.visible(true);
  await settle();
  assert.equal(publicCalls, 1);
  t.mock.timers.setTime(now + 60000);
  pending.resolve([{ id: "store-a", name: "store-a" }]);
  await settle();
  assert.equal(h.verifications.length, 0);
  assert.equal(h.state().view, null);
});

test("hiding a newly published receipt retires its expiry and poll before they can dispatch", async t => {
  const h = harness(t, "store-a");
  h.observe(state => {
    if (state.view) { h.observe(undefined); h.owner.hide(); }
  });
  h.visible(true);
  await settle();
  assert.deepEqual(h.state(), emptyFavoriteStoresView);
  h.tick(120000);
  await settle();
  assert.equal(h.verifications.length, 0);
  assert.equal(h.reads.length, 1);
  h.owner.stop();
  h.owner.sync();
  assert.equal(h.reads.length, 1);
});

test("detached owner replies cannot replace the next foreground entry", async t => {
  const pending = deferred();
  let calls = 0;
  const h = harness(t, "store-a", { readDetail: () => ++calls === 1 ? pending.promise : Promise.resolve(detail(false)) });
  h.visible(true);
  h.visible(false);
  h.visible(true);
  await settle();
  assert.equal(h.state().view.favorite, false);
  pending.resolve(detail(true));
  await settle();
  assert.equal(h.state().view.favorite, false);
});

test("expired or shorter revalidated identity evidence retires the view before another operation", async t => {
  const h = harness(t, "store-a", { verify: async () => session(now + 16000) });
  h.visible(true);
  await settle();
  const original = h.state().view;
  h.tick(15000);
  await settle();
  assert.equal(h.state().view.expiresAt, now + 16000);
  await h.owner.change(original, "store-a", false);
  assert.equal(h.writes.length, 0);
  h.tick(1000);
  assert.equal(h.state().view, null);
  await settle();
  assert.equal(h.reads.length, 2);
});

test("unknown mutation clears the verified snapshot; retry performs owner read rather than replay", async t => {
  let calls = 0;
  const h = harness(t, "store-a", { write: async () => { calls++; throw new Error("lost response"); } });
  h.visible(true);
  await settle();
  const original = h.state().view;
  await h.owner.change(original, "store-a", false);
  assert.equal(calls, 1);
  assert.equal(h.state().view, null);
  assert.ok(h.state().message);
  await h.owner.change(original, "store-a", false);
  assert.equal(calls, 1);
  h.owner.refresh();
  await settle();
  assert.equal(h.reads.length, 2);
});

test("pagination and removal use the exact current actor, snapshot and cursor", async t => {
  const h = harness(t, undefined, {
    readPage: async (_signal, expected, after) => {
      if (!after) return page(["store-a"], "store-a");
      assert.equal(expected, actor);
      assert.equal(after, "store-a");
      return page(["store-b"]);
    },
  });
  h.visible(true);
  await settle();
  const first = h.state().view;
  await h.owner.more(first);
  assert.deepEqual(h.state().view.items.map(item => item.id), ["store-a", "store-b"]);
  await h.owner.change(first, "store-a", false);
  assert.equal(h.writes.length, 0);
  await h.owner.change(h.state().view, "store-a", false);
  assert.deepEqual(h.state().view.items.map(item => item.id), ["store-b"]);
  assert.equal(h.writes[0].expected, actor);
  assert.equal(h.writes[0].favorite, false);
});

test("foreign actor or malformed receipt cannot publish; stopped mutation cannot leak late completion", async t => {
  const pending = deferred();
  const h = harness(t, "store-a", { write: () => pending.promise });
  h.visible(true);
  await settle();
  const work = h.owner.change(h.state().view, "store-a", false);
  h.visible(false);
  h.visible(true);
  await settle();
  pending.resolve({ ...detail(false), value: { ...detail(false).value, actorId: "synthetic-b" } });
  await work;
  assert.equal(h.state().view.favorite, true);
});

test("mismatched store, desired state or expired mutation receipts never confirm the action", async t => {
  const replies = [
    { ...detail(false), value: { ...detail(false).value, storeId: "store-b" } },
    detail(true),
    detail(false, now),
  ];
  const h = harness(t, "store-a", { write: async () => replies.shift() });
  h.visible(true);
  await settle();
  for (let i = 0; i < 3; i++) {
    await h.owner.change(h.state().view, "store-a", false);
    assert.equal(h.state().view, null);
    assert.equal(h.state().busy, false);
    assert.ok(h.state().message);
    h.owner.refresh();
    await settle();
  }
  assert.equal(h.state().view.favorite, true);
});

test("an expired Identity readback cannot establish favorite list proof", async t => {
  const h = harness(t, undefined, { verify: async () => session(now) });
  h.visible(true);
  await settle();
  assert.equal(h.state().view, null);
  assert.ok(h.state().message);
});

test("initial owner rejection, mismatched detail and invalid expiry never publish a private view", async t => {
  const values = [new Error("owner down"), { ...detail(), value: { ...detail().value, storeId: "store-b" } },
    detail(true, now), detail(true, Infinity), detail()];
  const h = harness(t, "store-a", { readDetail: async () => {
    const next = values.shift();
    if (next instanceof Error) throw next;
    return next;
  } });
  h.visible(true);
  await settle();
  for (let i = 0; i < 4; i++) {
    assert.equal(h.state().view, null);
    assert.ok(h.state().message);
    h.owner.refresh();
    await settle();
  }
  assert.equal(h.state().view.favorite, true);
  const view = h.state().view;
  await h.owner.change(view, "store-b", false);
  await h.owner.change(view, "store-a", true);
  await h.owner.more(view);
  assert.equal(h.writes.length, 0);
});

test("a current periodic identity failure or foreign actor conceals all favorite evidence", async t => {
  const replies = [new Error("revoked"), session(now + 120000, "synthetic-b"), session(now - 1), session(now + 180000)];
  const h = harness(t, "store-a", {
    readDetail: async () => detail(true, now + 120000),
    verify: async () => {
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  h.visible(true);
  await settle();
  for (let i = 0; i < 3; i++) {
    h.tick(15000);
    await settle();
    assert.equal(h.state().view, null);
    assert.ok(h.state().message);
    h.owner.refresh();
    await settle();
  }
  h.tick(15000);
  await settle();
  assert.equal(h.state().view.favorite, true);
  assert.equal(h.state().view.expiresAt, now + 120000);
});

test("list revalidation rejects changed actor, expired page and stale continuation", async t => {
  let current = page(["store-a"], "store-a");
  let identity = session();
  const h = harness(t, undefined, {
    readPage: async () => current,
    verify: async () => identity,
  });
  h.visible(true);
  await settle();
  for (const invalid of [
    { ...page(["store-b"]), value: { actorId: "synthetic-b", storeIds: ["store-b"] } },
    page(["store-b"], undefined, now),
    page(["store-a"]),
    page(["store-b"], "store-a"),
  ]) {
    current = invalid;
    await h.owner.more(h.state().view);
    assert.equal(h.state().view, null);
    assert.ok(h.state().message);
    current = page(["store-a"], "store-a");
    h.owner.refresh();
    await settle();
  }
  identity = session(now + 60000, "synthetic-b");
  current = page(["store-b"]);
  await h.owner.more(h.state().view);
  assert.equal(h.state().view, null);
  assert.ok(h.state().message);
});

test("one current action at a time; owner rejection and invalid receipt require a fresh read", async t => {
  let calls = 0;
  const pending = deferred();
  const h = harness(t, "store-a", { write: async () => {
    calls++;
    return calls === 1 ? pending.promise : { ...detail(false), value: { ...detail(false).value, actorId: "synthetic-b" } };
  } });
  h.visible(true);
  await settle();
  const original = h.state().view;
  const work = h.owner.change(original, "store-a", false);
  assert.equal(h.state().busy, true);
  await h.owner.change(original, "store-a", false);
  h.tick(15000);
  await settle();
  assert.equal(h.verifications.length, 0);
  assert.equal(calls, 1);
  pending.resolve(detail(false));
  await work;
  assert.equal(h.state().busy, false);
  assert.equal(h.state().view.favorite, false);
  h.owner.refresh();
  await settle();
  await h.owner.change(h.state().view, "store-a", false);
  assert.equal(h.state().view, null);
  assert.ok(h.state().message);
});

test("a long verified deadline is rechecked without premature expiry or extension", async t => {
  const expiry = now + 2147483647 + 10000;
  const h = harness(t, "store-a", { readDetail: async () => detail(true, expiry), verify: async () => session(expiry) });
  h.visible(true);
  await settle();
  const original = h.state().view;
  // Jump the wall clock independently of the timers; a late timer may not extend the lease.
  t.mock.timers.setTime(expiry - 1000);
  assert.equal(h.owner.isCurrent(original), true);
  t.mock.timers.setTime(expiry);
  assert.equal(h.owner.isCurrent(original), false);
  await h.owner.change(original, "store-a", false);
  assert.equal(h.writes.length, 0);
});

test("expiry during an in-flight action cannot publish the receipt before a delayed timer fires", async t => {
  const pending = deferred();
  const h = harness(t, "store-a", { write: () => pending.promise });
  h.visible(true);
  await settle();
  const original = h.state().view;
  const action = h.owner.change(original, "store-a", false);
  t.mock.timers.setTime(original.expiresAt);
  pending.resolve(detail(false, now + 120000));
  await action;
  assert.equal(h.state().view, null);
  assert.ok(h.state().message);
});

test("periodic checks are single-flight and retire the latest snapshot on foreign readback", async t => {
  const pending = deferred();
  let checks = 0;
  const h = harness(t, "store-a", { verify: () => { checks++; return pending.promise; } });
  h.visible(true);
  await settle();
  h.tick(15000);
  await settle();
  h.tick(15000);
  await settle();
  assert.equal(checks, 1);
  await h.owner.change(h.state().view, "store-a", false);
  assert.equal(h.state().view.favorite, false);
  pending.resolve(session(now + 60000, "synthetic-b"));
  await settle();
  assert.equal(h.state().view, null);
  assert.ok(h.state().message);
});

test("no duplicate or foreign list action and no continuation after the final page", async t => {
  const h = harness(t, undefined, { readPage: async () => page(["store-a"]) });
  h.visible(true);
  await settle();
  const view = h.state().view;
  await h.owner.change(view, "store-a", true);
  await h.owner.change(view, "store-b", false);
  await h.owner.more(view);
  assert.equal(h.writes.length, 0);
  await h.owner.change(view, "store-a", false);
  assert.deepEqual(h.state().view.items, []);
});

test("a late public detail result and its failed identity check cannot revive hidden favorites", async t => {
  const pending = deferred();
  let read = 0;
  const h = harness(t, undefined, {
    readPublic: async ids => ++read === 1 ? pending.promise : ids.map(id => ({ id, name: id })),
  });
  h.visible(true);
  await settle();
  h.visible(false);
  pending.resolve([{ id: "store-a", name: "retired" }]);
  await settle();
  assert.equal(h.state().view, null);
  assert.equal(h.verifications.length, 0);
  h.visible(true);
  await settle();
  assert.equal(h.state().view.items[0].name, "store-a");
});

test("noncanonical Identity expiry cannot admit favorite list or renew private display", async t => {
  const malformed = { actorId: actor, sessionExpiresAt: "2026-12-02" };
  const initial = harness(t, undefined, { verify: async () => malformed });
  initial.visible(true);
  await settle();
  assert.equal(initial.state().view, null);
  initial.owner.stop();
  t.mock.timers.reset();
  const current = harness(t, "store-a", { verify: async () => malformed });
  current.visible(true);
  await settle();
  assert.ok(current.state().view);
  current.tick(15000);
  await settle();
  assert.equal(current.state().view, null);
});


test("expired favorite evidence cannot reappear or authorize a mutation after clock rollback",async t=>{
  let mono=100;
  t.mock.method(performance,"now",()=>mono);
  const h=harness(t,"store-a",{readDetail:async()=>detail(true,now+500)});
  h.visible(true);await settle();
  const original=h.state().view;
  assert.equal(h.owner.isCurrent(original),true);
  mono+=1000;t.mock.timers.setTime(now+1000);
  assert.equal(h.owner.isCurrent(original),false);
  t.mock.timers.setTime(now-10000);
  assert.equal(h.owner.isCurrent(original),false);
  await h.owner.change(original,"store-a",false);
  assert.equal(h.writes.length,0);
});

test("favorites never start or renew a private entry when the Identity clock is invalid", async t => {
  let mono = NaN;
  t.mock.method(performance, "now", () => mono);
  const invalid = harness(t, "store-a");
  invalid.visible(true); await settle();
  assert.equal(invalid.reads.length, 0);
  assert.equal(invalid.state().view, null);
  invalid.owner.stop();
  t.mock.timers.reset();
  mono = 100;
  let reads = 0;
  const current = harness(t, "store-a", { readDetail: async () => { reads++; return detail(true, now + 1000); } });
  current.visible(true); await settle();
  assert.equal(current.state().view.favorite, true);
  mono = NaN;
  current.tick(1000); await settle();
  assert.equal(current.state().view, null);
  assert.equal(reads, 1);
  mono = 200;
  current.owner.refresh(); await settle();
  assert.equal(current.state().view, null);
  assert.equal(reads, 1);
});

test("retired read, verification and action failures cannot conceal a successor opened during foreground observation", async t => {
  for (const kind of ["read", "verify", "action"]) {
    const pending = deferred();
    let h, reenter = false, reads = 0;
    h = harness(t, "store-a", {
      active: () => {
        if (reenter) { reenter = false; h.owner.refresh(); }
        return true;
      },
      readDetail: async () => ++reads === 1 && kind === "read" ? pending.promise : detail(),
      verify: async () => kind === "verify" ? pending.promise : session(),
      write: async () => pending.promise,
    });
    h.owner.sync();
    await settle();
    let action;
    if (kind === "verify") { h.tick(15000); await settle(); }
    if (kind === "action") action = h.owner.change(h.state().view, "store-a", false);
    reenter = true;
    pending.reject(new Error("retired failure"));
    await action;
    await settle();
    assert.equal(reads, 2, kind);
    assert.ok(h.state().view, kind);
    assert.equal(h.owner.isCurrent(h.state().view), true, kind);
    assert.equal(h.state().message, "", kind);
    h.owner.stop();
    t.mock.timers.reset();
  }
});

test("withdrawal before abort cannot publish retired failure over a replacement read", async t => {
  const first = deferred(), second = deferred();
  let h, reads = 0;
  h = harness(t, "store-a", {
    readDetail: signal => {
      if (++reads !== 1) return second.promise;
      signal.addEventListener("abort", () => h.owner.refresh(), { once: true });
      return first.promise;
    },
  });
  h.visible(true);
  first.reject(new Error("old owner unavailable"));
  await settle();
  assert.equal(reads, 2);
  assert.deepEqual(h.state(), emptyFavoriteStoresView);
  second.resolve(detail());
  await settle();
  assert.equal(h.state().view.favorite, true);
  assert.equal(h.owner.isCurrent(h.state().view), true);
});

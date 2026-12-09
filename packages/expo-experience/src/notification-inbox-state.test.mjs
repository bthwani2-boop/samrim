import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationInbox, emptyNotificationInbox } from "./notification-inbox-state.ts";

const actor = "recipient-a";
const id = "captain-standing-2";
const expiresAt = Date.now() + 600000;
const item = { id, kind: "CAPTAIN_STANDING_APPROVED", occurredAt: "2026-12-01T05:00:00.000000Z", read: false };
const receipt = (read = false, recipient = actor, nextCursor) => ({
  expiresAt, value: { actorId: recipient, items: [{ ...item, read }], unreadCount: read ? 0 : 1, ...(nextCursor ? { nextCursor } : {}) },
});
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, options = {}) {
  let state = emptyNotificationInbox;
  let active = true;
  const calls = [];
  const inbox = createNotificationInbox({
    active: () => active,
    expiryNow: () => Date.now(),
    read: async (_signal, expected, after) => { calls.push(["read", expected, after]); return receipt(); },
    acknowledge: async (_signal, expected, event) => { calls.push(["ack", expected, event]); return { expiresAt, value: { actorId: actor, id, read: true } }; },
    ...options,
  }, next => { state = next; });
  t.after(() => inbox.stop());
  return { inbox, calls, state: () => state, active: value => { active = value; } };
}

test("inbox displays only the current receipt and discards delayed reads after blur", async t => {
  let resolve;
  const f = fixture(t, { read: () => new Promise(r => { resolve = r; }) });
  f.inbox.sync();
  assert.equal(f.state().view, null);
  f.active(false);
  f.inbox.hide();
  resolve(receipt());
  await turn();
  assert.equal(f.state().view, null);
  f.active(true);
  f.inbox.sync();
  resolve(receipt());
  await turn();
  assert.equal(f.inbox.isCurrent(f.state().view), true);
  assert.equal(f.state().view.page.actorId, actor);
});

test("acknowledgement is scoped, serialized and refreshes the actual owner page", async t => {
  let acknowledged = false;
  let writes = 0;
  let reads = 0;
  const f = fixture(t, {
    read: async (_signal, expected) => { reads++; assert.ok(expected === undefined || expected === actor); return receipt(acknowledged); },
    acknowledge: async (_signal, expected, event) => {
      writes++; assert.equal(expected, actor); assert.equal(event, id); acknowledged = true;
      return { expiresAt, value: { actorId: actor, id, read: true } };
    },
  });
  f.inbox.sync(); await turn();
  const original = f.state().view;
  await f.inbox.mark(original, "captain-standing-3");
  assert.equal(writes, 0);
  await Promise.all([f.inbox.mark(original, id), f.inbox.mark(original, id)]);
  assert.equal(writes, 1);
  assert.equal(reads, 2);
  assert.equal(f.state().view.page.unreadCount, 0);
  assert.equal(f.state().view.page.items[0].read, true);
  assert.equal(f.inbox.isCurrent(original), false);
});

test("unconfirmed writes conceal state and never automatically repeat the command", async t => {
  let writes = 0;
  const f = fixture(t, { acknowledge: async () => { writes++; throw new Error("lost receipt"); } });
  f.inbox.sync(); await turn();
  const original = f.state().view;
  await f.inbox.mark(original, id);
  assert.equal(writes, 1);
  assert.equal(f.state().view, null);
  assert.ok(f.state().message);
  f.inbox.refresh(); await turn();
  assert.equal(writes, 1);
  assert.equal(f.state().view.page.items[0].read, false);
});

test("pagination and refresh do not admit a different actor or expired receipt", async t => {
  const f = fixture(t, {
    read: async (_signal, _expected, after) => {
      if (after) return receipt(false, "recipient-b");
      return receipt(false, actor, id);
    },
  });
  f.inbox.sync(); await turn();
  await f.inbox.more(f.state().view);
  assert.equal(f.state().view, null);
  assert.ok(f.state().message);
  const expired = fixture(t, { read: async () => ({ ...receipt(), expiresAt: Date.now() - 1 }) });
  expired.inbox.sync(); await turn();
  assert.equal(expired.state().view, null);
});

test("fixed recipient admission, older and latest pages, stale actions", async t => {
  const otherId = "captain-standing-3";
  const f = fixture(t, {
    actorId: actor,
    read: async (_signal, expected, after) => {
      assert.equal(expected, actor);
      return after
        ? { expiresAt, value: { actorId: actor, items: [{ ...item, id: otherId }], unreadCount: 1 } }
        : receipt(false, actor, id);
    },
  });
  f.inbox.sync(); await turn();
  const first = f.state().view;
  await f.inbox.more(first);
  const older = f.state().view;
  assert.equal(older.after, id);
  assert.equal(older.page.items[0].id, otherId);
  await f.inbox.mark(first, id);
  assert.equal(f.state().view, older);
  await f.inbox.latest(older);
  assert.equal(f.state().view.after, undefined);
  const foreign = fixture(t, { actorId: actor, read: async () => receipt(false, "foreign") });
  foreign.inbox.sync(); await turn();
  assert.equal(foreign.state().view, null);
  assert.ok(foreign.state().message);
});

test("noncooperative read cannot hold a focused view busy indefinitely", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let resolve;
  let calls = 0;
  const f = fixture(t, { read: () => { calls++; return new Promise(r => { resolve = r; }); } });
  f.inbox.sync();
  f.inbox.refresh();
  assert.equal(calls, 1);
  assert.equal(f.state().busy, true);
  t.mock.timers.tick(20000);
  assert.equal(f.state().busy, false);
  assert.ok(f.state().message);
  resolve({ expiresAt: 60000, value: receipt().value });
  await turn();
  assert.equal(f.state().view, null);
});

test("lost acknowledgement deadline requires reread and never repeats the write", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let resolve;
  let writes = 0;
  let reads = 0;
  const f = fixture(t, {
    read: async () => { reads++; return { expiresAt: 60000, value: receipt().value }; },
    acknowledge: () => { writes++; return new Promise(r => { resolve = r; }); },
  });
  f.inbox.sync(); await turn();
  const operation = f.inbox.mark(f.state().view, id);
  assert.equal(f.state().view, null);
  t.mock.timers.tick(40000);
  assert.match(f.state().message, /لم تتأكد/);
  resolve({ expiresAt: 60000, value: { actorId: actor, id, read: true } });
  await operation;
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  await f.inbox.refresh();
  assert.equal(reads, 2);
  assert.equal(writes, 1);
});

test("expiry and periodic renewal withdraw the previous receipt before reading again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let resolve;
  let calls = 0;
  const f = fixture(t, {
    read: async () => ++calls === 1 ? { expiresAt: 2000, value: receipt().value } : new Promise(r => { resolve = r; }),
  });
  f.inbox.sync(); await turn();
  const old = f.state().view;
  assert.ok(f.inbox.isCurrent(old));
  t.mock.timers.tick(1000);
  assert.equal(f.inbox.isCurrent(old), false);
  assert.equal(f.state().view, null);
  resolve({ expiresAt: 60000, value: receipt().value });
  await turn();
  assert.ok(f.state().view);
  t.mock.timers.tick(15000);
  assert.equal(f.state().view, null);
  f.inbox.stop();
  resolve({ expiresAt: 60000, value: receipt().value });
  await turn();
  assert.equal(f.state().view, null);
});

test("wrong acknowledgement receipt and expired confirmation conceal data", async t => {
  for (const value of [
    { expiresAt, value: { actorId: actor, id: "different", read: true } },
    { expiresAt, value: { actorId: "foreign", id, read: true } },
    { expiresAt, value: { actorId: actor, id, read: false } },
    { expiresAt: 1, value: { actorId: actor, id, read: true } },
  ]) {
    const f = fixture(t, { acknowledge: async () => value });
    f.inbox.sync(); await turn();
    await f.inbox.mark(f.state().view, id);
    assert.equal(f.state().view, null);
    assert.ok(f.state().message);
  }
});

test("elapsed read deadline rejects a late receipt before timer delivery", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  let resolve;
  const f = fixture(t, { read: () => new Promise(r => { resolve = r; }) });
  f.inbox.sync();
  clock = 20000;
  resolve(receipt());
  await turn();
  assert.equal(f.state().view, null);
  assert.equal(f.state().busy, false);
  assert.ok(f.state().message);
});

test("late acknowledgement cannot dispatch its readback before a delayed timeout fires", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  let resolve;
  let reads = 0;
  let writes = 0;
  const f = fixture(t, {
    read: async () => { reads++; return receipt(); },
    acknowledge: () => { writes++; return new Promise(r => { resolve = r; }); },
  });
  f.inbox.sync(); await turn();
  const operation = f.inbox.mark(f.state().view, id);
  clock = 40000;
  resolve({ expiresAt, value: { actorId: actor, id, read: true } });
  await operation;
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.equal(f.state().view, null);
  assert.match(f.state().message, /لم تتأكد/);
  await f.inbox.refresh();
  assert.equal(reads, 2);
  assert.equal(writes, 1);
});

test("acknowledgement and readback share one elapsed operation deadline", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  let releaseAck;
  let releaseRead;
  let reads = 0;
  const f = fixture(t, {
    read: () => ++reads === 1 ? Promise.resolve(receipt()) : new Promise(r => { releaseRead = r; }),
    acknowledge: () => new Promise(r => { releaseAck = r; }),
  });
  f.inbox.sync(); await turn();
  const operation = f.inbox.mark(f.state().view, id);
  clock = 39999;
  releaseAck({ expiresAt, value: { actorId: actor, id, read: true } });
  await turn();
  assert.equal(reads, 2);
  clock = 40000;
  releaseRead(receipt(true));
  await operation;
  assert.equal(f.state().view, null);
  assert.equal(f.state().busy, false);
  assert.match(f.state().message, /تأكد إقرار القراءة/);
});

test("publishing busy state cannot dispatch a synchronously retired operation", async t => {
  let reads = 0;
  let writes = 0;
  let retire = false;
  let state = emptyNotificationInbox;
  const inbox = createNotificationInbox({
    active: () => true,
    expiryNow: () => Date.now(),
    read: async () => { reads++; return receipt(); },
    acknowledge: async () => { writes++; return { expiresAt, value: { actorId: actor, id, read: true } }; },
  }, next => {
    state = next;
    if (retire && next.busy) inbox.stop();
  });
  t.after(() => inbox.stop());
  inbox.sync(); await turn();
  assert.equal(reads, 1);
  retire = true;
  await inbox.mark(state.view, id);
  assert.equal(writes, 0);
  assert.equal(reads, 1);
  assert.equal(state.view, null);
  assert.equal(state.busy, false);
});

test("a focused inbox retains its admitted recipient across manual refresh, backgrounding and uncertain acknowledgement", async t => {
  for (const recovery of ["refresh", "foreground", "uncertain-ack"]) {
    let recipient = actor;
    const expectedActors = [];
    let writes = 0;
    const f = fixture(t, {
      read: async (_signal, expected) => {
        expectedActors.push(expected);
        return receipt(false, recipient);
      },
      acknowledge: async (_signal, expected, event) => {
        assert.equal(expected, actor);
        assert.equal(event, id);
        writes++;
        throw new Error("lost acknowledgement");
      },
    });
    f.inbox.sync();
    await turn();
    assert.equal(f.state().view.page.actorId, actor);
    if (recovery === "uncertain-ack") await f.inbox.mark(f.state().view, id);
    recipient = "recipient-b";
    if (recovery === "foreground") {
      f.active(false);
      f.inbox.hide();
      f.active(true);
      f.inbox.sync();
      await turn();
    } else {
      await f.inbox.refresh();
    }
    assert.deepEqual(expectedActors, [undefined, actor], recovery);
    assert.equal(f.state().view, null, recovery);
    assert.ok(f.state().message, recovery);
    assert.equal(writes, recovery === "uncertain-ack" ? 1 : 0);
    recipient = actor;
    await f.inbox.refresh();
    assert.equal(expectedActors.at(-1), actor);
    assert.equal(f.state().view.page.actorId, actor);
  }
});

test("a confirmed acknowledgement cannot publish contradictory unread readback", async t => {
  let writes = 0;
  let observedRead = false;
  const f = fixture(t, {
    read: async () => receipt(observedRead),
    acknowledge: async () => { writes++; return { expiresAt, value: { actorId: actor, id, read: true } }; },
  });
  f.inbox.sync(); await turn();
  await f.inbox.mark(f.state().view, id);
  assert.equal(writes, 1);
  assert.equal(f.state().view, null);
  assert.ok(f.state().message);
  await f.inbox.refresh();
  assert.equal(f.state().view, null);
  f.active(false); f.inbox.hide(); f.active(true); f.inbox.sync(); await turn();
  assert.equal(f.state().view, null);
  observedRead = true;
  await f.inbox.refresh();
  assert.equal(f.state().view.page.items[0].read, true);
  assert.equal(writes, 1);
});

test("confirmed readback recovery retains the original cursor without replaying the command", async t => {
  const olderId = "captain-standing-3";
  let reads = 0;
  let writes = 0;
  const cursors = [];
  const f = fixture(t, {
    read: async (_signal, expected, after) => {
      reads++;
      cursors.push(after);
      assert.ok(expected === undefined || expected === actor);
      if (reads === 1) return receipt(false, actor, id);
      if (reads === 2) return { expiresAt, value: { actorId: actor, items: [{ ...item, id: olderId }], unreadCount: 1 } };
      if (reads === 3) throw new Error("readback lost");
      // The owner page can legitimately move; do not invent a row or a count.
      return { expiresAt, value: { actorId: actor, items: [], unreadCount: 0 } };
    },
    acknowledge: async (_signal, expected, event) => {
      assert.equal(expected, actor);
      assert.equal(event, olderId);
      writes++;
      return { expiresAt, value: { actorId: actor, id: olderId, read: true } };
    },
  });
  f.inbox.sync(); await turn();
  await f.inbox.more(f.state().view);
  await f.inbox.mark(f.state().view, olderId);
  assert.equal(f.state().view, null);
  assert.match(f.state().message, /تأكد إقرار القراءة/);
  await f.inbox.refresh();
  assert.deepEqual(cursors, [undefined, id, id, id]);
  assert.equal(f.state().view.after, id);
  assert.deepEqual(f.state().view.page.items, []);
  assert.equal(writes, 1);
});

test("owner evidence expiry cannot be extended by the presentation wall clock", async t => {
  const wall = Date.now();
  let current = wall;
  const deadline = wall + 60000;
  const f = fixture(t, {
    expiryNow: () => current,
    read: async () => ({ ...receipt(), expiresAt: deadline }),
  });
  f.inbox.sync(); await turn();
  const original = f.state().view;
  assert.equal(f.inbox.isCurrent(original), true);
  current = deadline;
  assert.equal(f.inbox.isCurrent(original), false);
  await f.inbox.mark(original, id);
  assert.deepEqual(f.calls, []);
  await f.inbox.refresh();
  assert.equal(f.state().view, null);
});

test("acknowledgement readback cannot renew an elapsed original receipt", async t => {
  const wall = Date.now();
  let current = wall;
  const deadline = wall + 60000;
  let reads = 0;
  const g = fixture(t, {
    expiryNow: () => current,
    read: async () => {
      if (++reads === 1) return receipt();
      current = deadline;
      return receipt(true);
    },
    acknowledge: async () => ({ expiresAt: deadline, value: { actorId: actor, id, read: true } }),
  });
  g.inbox.sync(); await turn();
  await g.inbox.mark(g.state().view, id);
  assert.equal(g.state().view, null);
  assert.ok(g.state().message);
});

test("inbox never contacts the owner under a corrupt initial elapsed window", async t => {
  let clock = -100;
  t.mock.method(performance, "now", () => clock);
  const f = fixture(t);
  f.inbox.sync();
  await turn();
  assert.deepEqual(f.calls, []);
  assert.equal(f.state().view, null);
  assert.equal(f.state().busy, false);
  assert.ok(f.state().message);
  clock = 100;
  await f.inbox.refresh();
  assert.equal(f.calls.length, 1);
  assert.equal(f.state().view.page.actorId, actor);
});

test("a regressing pending window refuses the late receipt and permits a fresh read", async t => {
  let clock = 100, release, reads = 0;
  t.mock.method(performance, "now", () => clock);
  const f = fixture(t, { read: () => ++reads === 1 ? new Promise(r => { release = r; }) : Promise.resolve(receipt()) });
  f.inbox.sync();
  clock = 99;
  release(receipt());
  await turn();
  assert.equal(f.state().view, null);
  assert.equal(f.state().busy, false);
  await f.inbox.refresh();
  assert.equal(reads, 2);
  assert.equal(f.state().view.page.actorId, actor);
});

test("the pending observation must survive retirement and visible timer installation before publishing", async t => {
  for (const phase of ["clear", "install", "expiry", "foreground", "retire"]) {
    await t.test(phase, async t => {
      let mono = 100, wall = 1000, active = true, settle = false;
      let reads = 0, state = emptyNotificationInbox;
      const originalClear = globalThis.clearTimeout, originalSet = globalThis.setTimeout;
      t.mock.method(performance, "now", () => mono);
      let inbox;
      function disrupt() {
        settle = false;
        if (phase === "expiry") wall = 60000;
        else if (phase === "foreground") active = false;
        else if (phase === "retire") inbox.hide();
        else mono = 20100;
      }
      t.mock.method(globalThis, "clearTimeout", timer => {
        originalClear(timer);
        if (settle && phase !== "install") disrupt();
      });
      t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
        if (settle && phase === "install") disrupt();
        return originalSet(callback, delay, ...args);
      });
      const history = [];
      inbox = createNotificationInbox({
        actorId: actor, active: () => active, expiryNow: () => wall,
        read: async () => { if (++reads === 1) settle = true; return { expiresAt: 60000, value: receipt().value }; },
        acknowledge: async () => assert.fail("unexpected command"),
      }, next => { history.push(next); state = next; });
      t.after(() => inbox.stop());
      await inbox.refresh();
      assert.equal(state.view, null);
      assert.equal(state.busy, false);
      assert.equal(history.some(next => next.view !== null), false);
      active = true; wall = 1000; mono = 30100;
      await inbox.refresh();
      assert.equal(inbox.isCurrent(state.view), true);
      assert.equal(reads, 2);
    });
  }
});

test("confirmed acknowledgement survives expiration during readback retirement and refuses contradiction", async t => {
  let mono = 100, reads = 0, writes = 0, retire = false;
  let state = emptyNotificationInbox;
  const originalClear = globalThis.clearTimeout;
  t.mock.method(performance, "now", () => mono);
  t.mock.method(globalThis, "clearTimeout", timer => {
    originalClear(timer);
    if (retire) { retire = false; mono = 40100; }
  });
  const inbox = createNotificationInbox({
    actorId: actor, active: () => true, expiryNow: () => 1000,
    read: async () => {
      reads++;
      if (reads === 2) retire = true;
      return { expiresAt: 90000, value: receipt(reads === 2 || reads === 4).value };
    },
    acknowledge: async () => { writes++; return { expiresAt: 90000, value: { actorId: actor, id, read: true } }; },
  }, next => { state = next; });
  t.after(() => inbox.stop());
  await inbox.refresh();
  await inbox.mark(state.view, id);
  assert.equal(state.view, null);
  assert.ok(state.message);
  await inbox.refresh();
  assert.equal(state.view, null);
  assert.ok(state.message);
  await inbox.refresh();
  assert.equal(state.view.page.items[0].read, true);
  assert.equal(writes, 1);
  assert.equal(reads, 4);
  assert.equal(Reflect.set(state, "busy", true), false);
  assert.equal(Reflect.set(state.view, "expiresAt", Infinity), false);
});

test("view-derived interactions cannot dispatch after their original presentation expires", async t => {
  for (const operation of ["mark", "more", "latest"]) {
    for (const phase of ["retire", "publish"]) {
      await t.test(operation + "/" + phase, async t => {
        let now = 1000, reads = 0, writes = 0, expire = false;
        let state = emptyNotificationInbox;
        const originalClear = globalThis.clearTimeout;
        t.mock.method(globalThis, "clearTimeout", timer => {
          originalClear(timer);
          if (expire && phase === "retire") { expire = false; now = 2000; }
        });
        const inbox = createNotificationInbox({
          actorId: actor, active: () => true, expiryNow: () => now,
          read: async () => { reads++; return { expiresAt: reads === 1 ? 2000 : 90000, value: receipt(writes > 0, actor, id).value }; },
          acknowledge: async () => { writes++; return { expiresAt: 90000, value: { actorId: actor, id, read: true } }; },
        }, next => {
          state = next;
          if (expire && phase === "publish" && next.busy) { expire = false; now = 2000; }
        });
        t.after(() => inbox.stop());
        await inbox.refresh();
        const original = state.view;
        assert.ok(inbox.isCurrent(original));
        expire = true;
        if (operation === "mark") await inbox.mark(original, id);
        else await inbox[operation](original);
        assert.equal(writes, 0, "expired interaction cannot send acknowledgement");
        assert.equal(reads, 1, "expired interaction cannot send read");
        assert.equal(state.view, null);
        assert.equal(state.busy, false);
        await inbox.refresh();
        assert.equal(reads, 2);
        assert.ok(inbox.isCurrent(state.view));
      });
    }
  }
});

test("a dispatched view interaction settles from fresh owner evidence, not its superseded view", async t => {
  for (const operation of ["mark", "more", "latest"]) {
    await t.test(operation, async t => {
      let now = 1000, reads = 0, writes = 0, release;
      let state = emptyNotificationInbox;
      const inbox = createNotificationInbox({
        actorId: actor, active: () => true, expiryNow: () => now,
        read: async () => {
          if (++reads === 1) return { expiresAt: 2000, value: receipt(false, actor, id).value };
          if (operation !== "mark") await new Promise(resolve => { release = resolve; });
          return { expiresAt: 90000, value: receipt(writes > 0, actor).value };
        },
        acknowledge: async () => {
          writes++;
          await new Promise(resolve => { release = resolve; });
          return { expiresAt: 90000, value: { actorId: actor, id, read: true } };
        },
      }, next => { state = next; });
      t.after(() => inbox.stop());
      await inbox.refresh();
      const original = state.view;
      now = 1999;
      const pending = operation === "mark" ? inbox.mark(original, id) : inbox[operation](original);
      assert.equal(typeof release, "function");
      now = 2000;
      release();
      await pending;
      assert.equal(reads, 2);
      assert.equal(writes, operation === "mark" ? 1 : 0);
      assert.ok(inbox.isCurrent(state.view));
      assert.notEqual(state.view, original);
      assert.equal(state.view.expiresAt, 90000);
    });
  }
});


test("corrupt Identity expiry time denies initial, explicit and automatic inbox reads", async t => {
  for (const invalid of [NaN, Infinity, -Infinity, new Error("clock failed")]) {
    await t.test(String(invalid), async t => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
      let clock = invalid;
      let reads = 0;
      const f = fixture(t, {
        expiryNow: () => { if (clock instanceof Error) throw clock; return clock; },
        read: async () => { reads++; return { expiresAt: 60000, value: receipt().value }; },
      });
      f.inbox.sync();
      await f.inbox.refresh();
      assert.equal(reads, 0);
      assert.equal(f.state().view, null);
      assert.equal(f.state().busy, false);
      assert.ok(f.state().message);
      clock = 1000;
      await f.inbox.refresh();
      assert.ok(f.inbox.isCurrent(f.state().view));
      clock = invalid;
      t.mock.timers.tick(15000);
      await turn();
      assert.equal(reads, 1);
      assert.equal(f.state().view, null);
      assert.equal(f.state().busy, false);
      assert.ok(f.state().message);
    });
  }
});

test("foreground reconciliation retires an elapsed view before its delayed timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let clock = 1000, reads = 0, release;
  const f = fixture(t, {
    expiryNow: () => clock,
    read: async () => ++reads === 1
      ? { expiresAt: 2000, value: receipt().value }
      : new Promise(resolve => { release = resolve; }),
  });
  await f.inbox.refresh();
  const previous = f.state().view;
  clock = 2000;
  f.inbox.sync();
  assert.equal(reads, 2);
  assert.equal(f.inbox.isCurrent(previous), false);
  assert.equal(f.state().view, null);
  assert.equal(f.state().busy, true);
  f.inbox.sync();
  t.mock.timers.tick(1000);
  assert.equal(reads, 2);
  release({ expiresAt: 60000, value: receipt(true).value });
  await turn();
  assert.ok(f.inbox.isCurrent(f.state().view));
  assert.equal(f.state().view.page.items[0].read, true);
});

test("pending foreground reconciliation refuses invalid Identity time and aborts late readback", async t => {
  let clock = 1000, reads = 0, release, signal;
  const f = fixture(t, {
    expiryNow: () => clock,
    read: async activeSignal => {
      reads++;
      signal = activeSignal;
      return new Promise(resolve => { release = resolve; });
    },
  });
  f.inbox.sync();
  assert.equal(reads, 1);
  clock = NaN;
  f.inbox.sync();
  assert.equal(signal.aborted, true);
  assert.equal(f.state().view, null);
  assert.equal(f.state().busy, false);
  assert.ok(f.state().message);
  release({ expiresAt: 60000, value: receipt().value });
  await turn();
  assert.equal(f.state().view, null);
  assert.equal(reads, 1);
});

test("a newer hidden generation supersedes an initial observation even before any request exists", async t => {
  for (const action of ["sync", "refresh"]) {
    let state = emptyNotificationInbox, reads = 0, interrupt = true;
    const inbox = createNotificationInbox({
      active: () => {
        if (interrupt) { interrupt = false; inbox.hide(); }
        return true;
      },
      expiryNow: () => 1000,
      read: async () => { reads++; return { expiresAt: 60000, value: receipt().value }; },
      acknowledge: async () => assert.fail("unexpected command"),
    }, next => { state = next; });
    t.after(() => inbox.stop());
    await inbox[action]();
    await turn();
    assert.equal(reads, 0, action);
    assert.equal(state.view, null);
    await inbox.refresh();
    assert.equal(reads, 1);
    assert.ok(inbox.isCurrent(state.view));
  }
});

test("invalid time during busy publication cannot dispatch a private operation", async t => {
  for (const action of ["refresh", "mark", "more", "latest"]) {
    await t.test(action, async t => {
      let clock = 1000, reads = 0, writes = 0, interrupt = false;
      let state = emptyNotificationInbox;
      const inbox = createNotificationInbox({
        active: () => true, expiryNow: () => clock,
        read: async () => { reads++; return { expiresAt: 60000, value: receipt(false, actor, id).value }; },
        acknowledge: async () => { writes++; return { expiresAt: 60000, value: { actorId: actor, id, read: true } }; },
      }, next => {
        state = next;
        if (interrupt && next.busy) clock = NaN;
      });
      t.after(() => inbox.stop());
      await inbox.refresh();
      const original = state.view;
      interrupt = true;
      if (action === "refresh") await inbox.refresh();
      else if (action === "mark") await inbox.mark(original, id);
      else await inbox[action](original);
      assert.equal(reads, 1);
      assert.equal(writes, 0);
      assert.equal(state.view, null);
      assert.equal(state.busy, false);
    });
  }
});


test("each acknowledgement and readback must carry its own finite expiry evidence", async t => {
  for (const badExpiry of [undefined, NaN, Infinity, -Infinity]) {
    for (const stage of ["acknowledgement", "readback"]) {
      await t.test(stage + "/" + String(badExpiry), async t => {
        let reads = 0, writes = 0;
        const f = fixture(t, {
          expiryNow: () => 1000,
          read: async () => {
            reads++;
            return { expiresAt: reads > 1 && stage === "readback" ? badExpiry : 60000,
              value: receipt(writes > 0).value };
          },
          acknowledge: async () => {
            writes++;
            return { expiresAt: stage === "acknowledgement" ? badExpiry : 60000,
              value: { actorId: actor, id, read: true } };
          },
        });
        await f.inbox.refresh();
        await f.inbox.mark(f.state().view, id);
        assert.equal(writes, 1);
        assert.equal(reads, stage === "acknowledgement" ? 1 : 2);
        assert.equal(f.state().view, null);
        assert.equal(f.state().busy, false);
        assert.ok(f.state().message);
      });
    }
  }
});

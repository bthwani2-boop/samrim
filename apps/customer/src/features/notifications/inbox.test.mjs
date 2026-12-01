import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationInbox, emptyNotificationInbox } from "./inbox-view.ts";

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

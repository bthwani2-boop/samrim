import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { DshPublicError, declineCurrentCaptainDispatchOffer } from "@bthwani/dsh";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { createCaptainDispatchAccess } from "./dispatch-access.ts";

const initialClock = Date.parse("2026-12-08T01:05:00Z");
const captain = { actorId: "captain-1", status: "APPROVED", version: 1 };

function makeOffer(offerId, expiresAt = "2026-12-08T01:10:00Z") {
  return { offerId, orderId: "order-1001", coarseDeliveryArea: "مدينة - حي", offeredAt: "2026-12-08T01:00:00Z", expiresAt };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function storage() {
  const backing = new Map();
  return {
    backing,
    port: Object.freeze({
      async digest(value) { return createHash("sha256").update(value).digest("hex"); },
      async read(key) { return backing.get(key) ?? null; },
      async write(key, raw) { if (raw === null) backing.delete(key); else backing.set(key, raw); },
      lock(key, action, signal) { return withNativeRecoveryLock("android", key, signal, action); },
    }),
  };
}

function fixture(actorId = captain.actorId) {
  let clock = initialClock;
  let active = null;
  let offers = [makeOffer("offer-0001"), makeOffer("offer-0002")];
  const calls = { assignments: 0, lists: 0, commands: [] };
  const receipt = value => ({ value, expiresAt: clock + 60_000 });
  function assign(offerId, assignmentId) {
    active = { assignmentId, orderId: "order-1001", offerId, assignedByActorId: actorId, assignedAt: "2026-12-08T01:05:01Z" };
    offers = offers.filter(offer => offer.offerId !== offerId);
    return active;
  }
  const client = {
    async getActiveAssignment() { calls.assignments++; return receipt({ actorId, assignment: active }); },
    async listOffers() { calls.lists++; return receipt({ actorId, items: offers }); },
    async acceptOffer(_standing, offerId, assignmentId, operationId) {
      calls.commands.push({ kind: "accept", offerId, assignmentId, operationId });
      assign(offerId, assignmentId);
      return receipt({ actorId, offerId, assignmentId, state: "ASSIGNED" });
    },
    async declineOffer(_standing, offerId, operationId) {
      calls.commands.push({ kind: "decline", offerId, operationId });
      offers = offers.filter(offer => offer.offerId !== offerId);
      return receipt({ actorId, offerId, state: "DECLINED" });
    },
  };
  return {
    client, calls, receipt, assign, now: () => clock,
    get active() { return active; }, set active(value) { active = value; },
    get offers() { return offers; }, set offers(value) { offers = value; },
    advance(ms) { clock += ms; },
  };
}

async function mount(t, owner, backing = storage(), standing = captain) {
  const access = createCaptainDispatchAccess(standing, owner.client, owner.now, backing.port);
  const focus = access.focus(false, () => true);
  t.after(() => focus.dispose());
  focus.setActive(true);
  await settle(access);
  return { access, focus, backing };
}

async function settle(access) {
  if (access.getSnapshot().kind !== "checking") return;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { unsubscribe(); reject(new Error("dispatch presentation did not settle")); }, 2500);
    const unsubscribe = access.subscribe(() => {
      if (access.getSnapshot().kind === "checking") return;
      clearTimeout(timeout);
      unsubscribe();
      resolve();
    });
  });
}

test("fresh acceptance withdraws offers immediately and publishes only exact active owner readback", async t => {
  const owner = fixture();
  const gate = deferred();
  const started = deferred();
  const accept = owner.client.acceptOffer;
  owner.client.acceptOffer = async (...args) => {
    const result = await accept(...args);
    started.resolve();
    await gate.promise;
    return result;
  };
  const { access, backing } = await mount(t, owner);
  assert.equal(access.getSnapshot().offers.length, 2);
  access.accept("offer-0001");
  await started.promise;
  assert.equal(access.getSnapshot().kind, "checking");
  access.accept("offer-0002");
  access.decline("offer-0002");
  gate.resolve();
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment.assignmentId, owner.active.assignmentId);
  assert.deepEqual(access.getSnapshot().offers, []);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.equal(backing.backing.size, 0);
  access.accept("offer-0002");
  access.decline("offer-0002");
  assert.equal(owner.calls.commands.length, 1);
  owner.active = null;
  access.refresh();
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment, null);
  assert.deepEqual(access.getSnapshot().offers.map(o => o.offerId), ["offer-0002"]);
});

test("decline uses a fresh list rather than filtering stale offers and blur withdraws presentation", async t => {
  const owner = fixture();
  const decline = owner.client.declineOffer;
  owner.client.declineOffer = async (...args) => {
    const result = await decline(...args);
    owner.offers = [makeOffer("offer-new-001")];
    return result;
  };
  const { access, focus } = await mount(t, owner);
  access.decline("offer-0002");
  await settle(access);
  assert.deepEqual(access.getSnapshot().offers.map(o => o.offerId), ["offer-new-001"]);
  assert.ok(access.getSnapshot().actionFeedback);
  focus.setActive(false);
  assert.equal(access.getSnapshot().kind, "checking");
});

test("active owner read is mandatory and rejects absent, malformed, wrong-actor and expired evidence", async t => {
  for (const mode of ["missing", "wrong-actor", "malformed", "expired", "failure"]) {
    await t.test(mode, async t => {
      const owner = fixture();
      if (mode === "missing") delete owner.client.getActiveAssignment;
      else owner.client.getActiveAssignment = async () => {
        if (mode === "failure") throw new DshPublicError(503, "OWNER_UNAVAILABLE");
        if (mode === "expired") return { value: { actorId: captain.actorId, assignment: null }, expiresAt: owner.now() };
        if (mode === "wrong-actor") return owner.receipt({ actorId: "captain-other", assignment: null });
        return owner.receipt({ actorId: captain.actorId, assignment: {} });
      };
      const { access } = await mount(t, owner);
      assert.equal(access.getSnapshot().kind, "unavailable");
      assert.equal(owner.calls.lists, 0);
      access.accept("offer-0001");
      assert.equal(owner.calls.commands.length, 0);
    });
  }
});

test("assignment becoming active during list read suppresses every offer", async t => {
  const owner = fixture();
  const list = owner.client.listOffers;
  owner.client.listOffers = async (...args) => {
    const result = await list(...args);
    owner.assign("offer-0001", "assign-other-001");
    return result;
  };
  const { access } = await mount(t, owner);
  assert.equal(access.getSnapshot().activeAssignment.assignmentId, "assign-other-001");
  assert.deepEqual(access.getSnapshot().offers, []);
  assert.equal(owner.calls.assignments, 2);
});

test("a stale idle view cannot issue a new command after another device assigns the Captain", async t => {
  const owner = fixture();
  const { access } = await mount(t, owner);
  owner.assign("offer-0002", "assign-other-002");
  access.accept("offer-0001");
  await settle(access);
  assert.equal(owner.calls.commands.length, 0);
  assert.equal(access.getSnapshot().activeAssignment.assignmentId, "assign-other-002");
  assert.deepEqual(access.getSnapshot().offers, []);
});

test("expired, vanished and unknown offers never reach the owner as a fresh command", async t => {
  const owner = fixture();
  owner.offers.push(makeOffer("offer-expired-01", "2026-12-08T01:04:00Z"));
  const { access } = await mount(t, owner);
  assert.equal(access.getSnapshot().offers.length, 2);
  access.accept("offer-expired-01");
  access.accept("offer-unknown-01");
  owner.offers = [makeOffer("offer-0002")];
  access.accept("offer-0001");
  await settle(access);
  assert.equal(owner.calls.commands.length, 0);
  owner.advance(6 * 60_000);
  assert.equal(access.getSnapshot().kind, "checking");
  access.accept("offer-0002");
  assert.equal(owner.calls.commands.length, 0);
});

test("unknown acceptance is recovered by matching owner readback without a second command", async t => {
  const owner = fixture();
  const accept = owner.client.acceptOffer;
  owner.client.acceptOffer = async (...args) => {
    await accept(...args);
    throw new DshPublicError(504, "OPERATION_RESULT_UNKNOWN");
  };
  const { access, backing } = await mount(t, owner);
  access.accept("offer-0001");
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment.assignmentId, owner.active.assignmentId);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.equal(backing.backing.size, 0);
  assert.equal(owner.calls.commands.length, 1);
});

test("unknown acceptance survives blur/remount and disappearance/expiry; only exact recovery replays", async t => {
  const owner = fixture();
  const shared = storage();
  const accept = owner.client.acceptOffer;
  let fail = true;
  owner.client.acceptOffer = async (...args) => {
    if (fail) {
      owner.calls.commands.push({ kind: "accept", offerId: args[1], assignmentId: args[2], operationId: args[3] });
      throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
    }
    return accept(...args);
  };
  const first = await mount(t, owner, shared);
  first.access.accept("offer-0001");
  await settle(first.access);
  assert.equal(first.access.getSnapshot().pendingRecovery.offerId, "offer-0001");
  assert.deepEqual(first.access.getSnapshot().offers, []);
  first.focus.setActive(false);
  first.focus.setActive(true);
  await settle(first.access);
  assert.equal(first.access.getSnapshot().pendingRecovery.operationId, owner.calls.commands[0].operationId);
  first.focus.dispose();
  owner.advance(15 * 60_000);
  owner.offers = [];
  const second = await mount(t, owner, shared);
  second.access.accept("offer-0002");
  second.access.decline("offer-0001");
  assert.equal(owner.calls.commands.length, 1);
  fail = false;
  second.access.recover();
  await settle(second.access);
  assert.deepEqual(owner.calls.commands[0], owner.calls.commands[1]);
  assert.equal(second.access.getSnapshot().activeAssignment.assignmentId, owner.active.assignmentId);
  assert.equal(shared.backing.size, 0);
});

test("post-command read failure never exposes stale offers and preserves exact identity", async t => {
  const owner = fixture();
  const read = owner.client.getActiveAssignment;
  const accept = owner.client.acceptOffer;
  let unavailable = false;
  owner.client.getActiveAssignment = async (...args) => {
    if (unavailable) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    return read(...args);
  };
  owner.client.acceptOffer = async (...args) => {
    const result = await accept(...args);
    unavailable = true;
    return result;
  };
  const { access, backing } = await mount(t, owner);
  access.accept("offer-0001");
  await settle(access);
  assert.equal(access.getSnapshot().kind, "unavailable");
  assert.equal(backing.backing.size, 1);
  access.accept("offer-0002");
  assert.equal(owner.calls.commands.length, 1);
  unavailable = false;
  access.refresh();
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment.assignmentId, owner.active.assignmentId);
  assert.equal(backing.backing.size, 0);
});

test("fresh ASSIGNED without matching active readback is unresolved; exact historical replay can settle", async t => {
  const owner = fixture();
  let replay = false;
  owner.client.acceptOffer = async (_standing, offerId, assignmentId, operationId) => {
    owner.calls.commands.push({ kind: "accept", offerId, assignmentId, operationId });
    return owner.receipt({ actorId: captain.actorId, offerId, assignmentId, state: replay ? "REPLAYED" : "ASSIGNED" });
  };
  const { access, backing } = await mount(t, owner);
  access.accept("offer-0001");
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment, null);
  assert.equal(access.getSnapshot().pendingRecovery.offerId, "offer-0001");
  assert.deepEqual(access.getSnapshot().offers, []);
  assert.equal(backing.backing.size, 1);
  replay = true;
  owner.offers = [makeOffer("offer-0002")];
  access.recover();
  await settle(access);
  assert.deepEqual(owner.calls.commands[0], owner.calls.commands[1]);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.equal(access.getSnapshot().offers.length, 1);
  assert.equal(backing.backing.size, 0);
});

test("wrong assignment offer identity does not clear a pending journal", async t => {
  const owner = fixture();
  owner.client.acceptOffer = async (_standing, offerId, assignmentId, operationId) => {
    owner.calls.commands.push({ kind: "accept", offerId, assignmentId, operationId });
    owner.assign("offer-0002", assignmentId);
    throw new DshPublicError(504, "OPERATION_RESULT_UNKNOWN");
  };
  const { access, backing } = await mount(t, owner);
  access.accept("offer-0001");
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment.offerId, "offer-0002");
  assert.equal(access.getSnapshot().pendingRecovery.offerId, "offer-0001");
  assert.deepEqual(access.getSnapshot().offers, []);
  assert.equal(backing.backing.size, 1);
});

test("unknown decline survives blur and a local conflict is not a settled owner refusal", async t => {
  const owner = fixture();
  const decline = owner.client.declineOffer;
  let attempt = 0;
  owner.client.declineOffer = async (...args) => {
    if (++attempt < 3) {
      owner.calls.commands.push({ kind: "decline", offerId: args[1], operationId: args[2] });
      throw new DshPublicError(attempt === 1 ? 503 : 409, attempt === 1 ? "OPERATION_RESULT_UNKNOWN" : "DISPATCH_CONFLICT");
    }
    return decline(...args);
  };
  const { access, focus, backing } = await mount(t, owner);
  access.decline("offer-0001");
  await settle(access);
  focus.setActive(false);
  focus.setActive(true);
  await settle(access);
  access.recover();
  await settle(access);
  assert.equal(access.getSnapshot().pendingRecovery.kind, "decline");
  assert.equal(backing.backing.size, 1);
  access.recover();
  await settle(access);
  assert.deepEqual(owner.calls.commands[0], owner.calls.commands[1]);
  assert.deepEqual(owner.calls.commands[1], owner.calls.commands[2]);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.equal(backing.backing.size, 0);
});

test("exact admitted SDK wire conflict settles a refusal after current owner readback", async t => {
  const owner = fixture();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(String(url)).pathname, "/v1/captains/me/dispatch-offers/offer-0001/decline");
    assert.equal(init.method, "POST");
    owner.offers = [makeOffer("offer-0002")];
    return Response.json({ error: "DISPATCH_CONFLICT" }, { status: 409, headers: { "Cache-Control": "no-store" } });
  });
  owner.client.declineOffer = async (_standing, offerId, operationId, signal) => {
    owner.calls.commands.push({ kind: "decline", offerId, operationId });
    const value = await declineCurrentCaptainDispatchOffer("http://127.0.0.1:3212", Buffer.alloc(32, 5).toString("base64url"), captain.actorId, offerId, operationId, signal);
    return owner.receipt(value);
  };
  const { access, backing } = await mount(t, owner);
  access.decline("offer-0001");
  await settle(access);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.deepEqual(access.getSnapshot().offers.map(o => o.offerId), ["offer-0002"]);
  assert.ok(access.getSnapshot().actionError);
  assert.equal(backing.backing.size, 0);
});

test("actor-isolated storage and structurally valid but altered operation identity fail closed", async t => {
  const shared = storage();
  const ownerA = fixture("captain-a");
  ownerA.client.acceptOffer = async () => { throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN"); };
  const a = await mount(t, ownerA, shared, { ...captain, actorId: "captain-a" });
  a.access.accept("offer-0001");
  await settle(a.access);
  a.focus.dispose();
  const ownerB = fixture("captain-b");
  const b = await mount(t, ownerB, shared, { ...captain, actorId: "captain-b" });
  assert.equal(b.access.getSnapshot().pendingRecovery, null);
  assert.equal(b.access.getSnapshot().offers.length, 2);
  const [key] = shared.backing.keys();
  const raw = JSON.parse(shared.backing.get(key));
  shared.backing.set(key, JSON.stringify({ ...raw, operationId: "altered-operation-id" }));
  const corrupted = await mount(t, ownerA, shared, { ...captain, actorId: "captain-a" });
  assert.equal(corrupted.access.getSnapshot().kind, "unavailable");
  assert.equal(shared.backing.size, 1);
});

test("same-actor concurrent views reconcile under the existing recovery lock before fresh commands", async t => {
  const owner = fixture();
  const shared = storage();
  const first = await mount(t, owner, shared);
  const second = await mount(t, owner, shared);
  const gate = deferred();
  const started = deferred();
  const accept = owner.client.acceptOffer;
  owner.client.acceptOffer = async (...args) => {
    started.resolve();
    await gate.promise;
    return accept(...args);
  };
  first.access.accept("offer-0001");
  await started.promise;
  second.access.accept("offer-0002");
  gate.resolve();
  await Promise.all([settle(first.access), settle(second.access)]);
  assert.equal(owner.calls.commands.length, 1);
  assert.equal(first.access.getSnapshot().activeAssignment.assignmentId, second.access.getSnapshot().activeAssignment.assignmentId);
  assert.equal(shared.backing.size, 0);
});

test("blur during a dispatched command rejects its late result and refocus reconciles the same persisted identity", async t => {
  const owner = fixture();
  const gate = deferred();
  const dispatched = deferred();
  const accept = owner.client.acceptOffer;
  owner.client.acceptOffer = async (...args) => {
    const result = await accept(...args);
    dispatched.resolve();
    await gate.promise;
    return result;
  };
  const { access, focus, backing } = await mount(t, owner);
  access.accept("offer-0001");
  await dispatched.promise;
  focus.setActive(false);
  assert.equal(access.getSnapshot().kind, "checking");
  assert.equal(backing.backing.size, 1);
  focus.setActive(true);
  gate.resolve();
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment.assignmentId, owner.active.assignmentId);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.equal(owner.calls.commands.length, 1);
  assert.equal(backing.backing.size, 0);
});

test("corrupt journal and invalid digest deny owner access without discarding persisted evidence", async t => {
  for (const mode of ["json", "foreign-actor", "digest"]) {
    await t.test(mode, async t => {
      const owner = fixture();
      const shared = storage();
      const key = "bthwani.captain.dispatch.recovery.v1." +
        createHash("sha256").update(`bthwani:captain-dispatch-journal:v1:${captain.actorId}`).digest("hex").slice(0, 32);
      if (mode === "json") shared.backing.set(key, "{invalid");
      if (mode === "foreign-actor") shared.backing.set(key, JSON.stringify({
        actorId: "captain-other", offerId: "offer-0001", operationId: "op-acc-1234", assignmentId: "assign-1234", kind: "accept",
      }));
      const backing = mode === "digest" ? { backing: shared.backing, port: { ...shared.port, async digest() { return "invalid"; } } } : shared;
      const before = [...shared.backing];
      const { access } = await mount(t, owner, backing);
      assert.equal(access.getSnapshot().kind, "unavailable");
      assert.equal(owner.calls.assignments, 0);
      assert.equal(owner.calls.commands.length, 0);
      assert.deepEqual([...shared.backing], before);
    });
  }
});

test("owner evidence expiring during final journal readback cannot publish an idle view", async t => {
  const owner = fixture();
  const shared = storage();
  const read = owner.client.getActiveAssignment;
  let expire = false;
  owner.client.getActiveAssignment = async (...args) => {
    const result = await read(...args);
    if (owner.calls.assignments === 2) expire = true;
    return result;
  };
  const backing = { backing: shared.backing, port: {
    ...shared.port,
    async read(key) {
      const raw = await shared.port.read(key);
      if (expire) { expire = false; owner.advance(60_001); }
      return raw;
    },
  } };
  const { access } = await mount(t, owner, backing);
  assert.equal(access.getSnapshot().kind, "unavailable");
  access.accept("offer-0001");
  assert.equal(owner.calls.commands.length, 0);
});

test("fresh identity expiring during durable confirmation is never dispatched", async t => {
  const owner = fixture();
  const shared = storage();
  let persistedReads = 0;
  const backing = { backing: shared.backing, port: {
    ...shared.port,
    async read(key) {
      const raw = await shared.port.read(key);
      if (raw !== null && ++persistedReads === 2) owner.advance(60_001);
      return raw;
    },
  } };
  const { access } = await mount(t, owner, backing);
  access.accept("offer-0001");
  await settle(access);
  assert.equal(owner.calls.commands.length, 0);
  assert.equal(shared.backing.size, 0);
  assert.equal(access.getSnapshot().kind, "ready");
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.equal(access.getSnapshot().offers.length, 2);
});

test("only the current owner snapshot is exposed; expiry triggers a fresh read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const owner = fixture();
  const read = owner.client.getActiveAssignment;
  owner.client.getActiveAssignment = async (...args) => {
    const result = await read(...args);
    return { ...result, expiresAt: owner.now() + 1000 };
  };
  const { access } = await mount(t, owner);
  assert.equal(access.getServerSnapshot().kind, "checking");
  assert.equal(access.getSnapshot().kind, "ready");
  owner.assign("offer-0002", "assign-expiry-1");
  owner.advance(1000);
  assert.equal(access.getSnapshot().kind, "checking");
  t.mock.timers.tick(1000);
  await settle(access);
  assert.equal(access.getSnapshot().activeAssignment.assignmentId, "assign-expiry-1");
  assert.deepEqual(access.getSnapshot().offers, []);
});

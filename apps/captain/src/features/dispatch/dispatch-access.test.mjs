import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { createCaptainDispatchAccess } from "./dispatch-access.ts";

const standing = {
  actorId: "captain-1",
  status: "APPROVED",
  version: 1,
};

function makeOffer(id, expiresAt = "2026-12-08T01:10:00Z") {
  return {
    offerId: id,
    orderId: "order-1001",
    coarseDeliveryArea: "صنعاء — حدة",
    offeredAt: "2026-12-08T01:00:00Z",
    expiresAt,
  };
}

function createSharedRecoveryPort() {
  const backing = new Map();
  return {
    backing,
    port: Object.freeze({
      async digest(value) {
        return createHash("sha256").update(value).digest("hex");
      },
      async read(key) {
        return backing.get(key) ?? null;
      },
      async write(key, raw) {
        if (raw === null) backing.delete(key);
        else backing.set(key, raw);
      },
      lock(key, action, signal) {
        return withNativeRecoveryLock("android", key, signal, action);
      },
    }),
  };
}

async function settle() {
  await new Promise(r => setTimeout(r, 30));
}

test("captain dispatch access loads offers, accepts/declines, handles 409 conflict, and clears presentation on blur", async () => {
  const clock = 1_000_000;
  let conflictNext = false;
  const client = {
    async listOffers() {
      return {
        value: { actorId: "captain-1", items: [makeOffer("offer-0001"), makeOffer("offer-0002")] },
        expiresAt: clock + 60_000,
      };
    },
    async acceptOffer(_standing, offerId, assignmentId) {
      if (conflictNext) throw new DshPublicError(409, "DISPATCH_CONFLICT");
      return {
        value: { actorId: "captain-1", offerId, assignmentId, state: "ASSIGNED" },
        expiresAt: clock + 60_000,
      };
    },
    async declineOffer(_standing, offerId) {
      return {
        value: { actorId: "captain-1", offerId, state: "DECLINED" },
        expiresAt: clock + 60_000,
      };
    },
  };

  const access = createCaptainDispatchAccess(standing, client, () => clock);
  const focus = access.focus(false, () => true);
  focus.setActive(true);
  await settle();
  let view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.offers.length, 2);
  assert.equal(view.pendingRecovery, null);

  access.accept("offer-0001");
  await settle();
  view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.offers.length, 1);
  assert.equal(view.offers[0].offerId, "offer-0002");
  assert.ok(view.actionFeedback?.includes("قبول"));
  assert.equal(view.pendingRecovery, null);

  conflictNext = true;
  access.accept("offer-0002");
  await settle();
  view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.ok(view.actionError?.includes("لم يعد"));
  assert.equal(view.pendingRecovery, null);

  // Refresh to reload offer-0002 and decline it.
  conflictNext = false;
  access.refresh();
  await settle();
  access.decline("offer-0002");
  await settle();
  view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.offers.length, 1);
  assert.equal(view.offers[0].offerId, "offer-0001");
  assert.equal(view.pendingRecovery, null);

  focus.setActive(false);
  assert.equal(access.getSnapshot().kind, "checking");
  focus.dispose();
});

test("captain dispatch access reuses original operationId/assignmentId on unknown failure retry and blocks fresh expired offers", async () => {
  let clock = Date.parse("2026-12-08T01:05:00Z");
  const seen = [];
  let failOnce = true;
  const client = {
    async listOffers() {
      return {
        value: {
          actorId: "captain-1",
          items: [
            makeOffer("offer-retry-1"),
            makeOffer("offer-expired-1", "2026-12-08T01:04:00Z"),
          ],
        },
        expiresAt: clock + 60_000,
      };
    },
    async acceptOffer(_standing, offerId, assignmentId, operationId) {
      seen.push({ offerId, assignmentId, operationId });
      if (failOnce) {
        failOnce = false;
        throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      }
      return {
        value: { actorId: "captain-1", offerId, assignmentId, state: "REPLAYED" },
        expiresAt: clock + 60_000,
      };
    },
    async declineOffer() {
      throw new Error("should not call decline for expired offer");
    },
  };

  const access = createCaptainDispatchAccess(standing, client, () => clock);
  const focus = access.focus(false, () => true);
  focus.setActive(true);
  await settle();

  // Fresh expired offer with no prior attempt is rejected locally without touching the owner.
  access.accept("offer-expired-1");
  await settle();
  assert.equal(seen.length, 0);
  assert.equal(access.getSnapshot().offers.length, 1);
  assert.equal(access.getSnapshot().pendingRecovery, null);

  // Unknown 503 failure preserves original operationId and assignmentId for safe retry.
  access.accept("offer-retry-1");
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(access.getSnapshot().pendingRecovery?.offerId, "offer-retry-1");

  access.accept("offer-retry-1");
  await settle();
  assert.equal(seen.length, 2);
  assert.equal(seen[0].operationId, seen[1].operationId);
  assert.equal(seen[0].assignmentId, seen[1].assignmentId);
  assert.equal(access.getSnapshot().offers.length, 0);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  focus.dispose();
});

test("unknown outcome survives blur and refocus without mutating operationId or assignmentId", async () => {
  const clock = Date.parse("2026-12-08T01:05:00Z");
  const seen = [];
  let failOnce = true;
  const client = {
    async listOffers() {
      return {
        value: { actorId: "captain-1", items: [makeOffer("offer-blur-001")] },
        expiresAt: clock + 60_000,
      };
    },
    async acceptOffer(_standing, offerId, assignmentId, operationId) {
      seen.push({ offerId, assignmentId, operationId });
      if (failOnce) {
        failOnce = false;
        throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      }
      return {
        value: { actorId: "captain-1", offerId, assignmentId, state: "REPLAYED" },
        expiresAt: clock + 60_000,
      };
    },
    async declineOffer() {
      throw new Error("unexpected decline");
    },
  };

  const access = createCaptainDispatchAccess(standing, client, () => clock);
  const focus = access.focus(false, () => true);
  focus.setActive(true);
  await settle();

  access.accept("offer-blur-001");
  await settle();
  assert.equal(seen.length, 1);

  focus.setActive(false);
  assert.equal(access.getSnapshot().kind, "checking");

  focus.setActive(true);
  await settle();
  assert.equal(access.getSnapshot().kind, "ready");
  assert.equal(access.getSnapshot().pendingRecovery?.offerId, "offer-blur-001");

  access.accept("offer-blur-001");
  await settle();
  assert.equal(seen.length, 2);
  assert.equal(seen[0].operationId, seen[1].operationId);
  assert.equal(seen[0].assignmentId, seen[1].assignmentId);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.ok(access.getSnapshot().actionFeedback?.includes("قبول"));
  focus.dispose();
});

test("unknown outcome survives remount/restart, offer disappearance, and offer expiry, and refuses conflicting actions", async () => {
  let clock = Date.parse("2026-12-08T01:05:00Z");
  const shared = createSharedRecoveryPort();
  const seen = [];
  let offers = [makeOffer("offer-remount-1"), makeOffer("offer-other-2")];
  let mode = "timeout-fail";

  const client = {
    async listOffers() {
      return {
        value: { actorId: "captain-1", items: offers },
        expiresAt: clock + 60_000,
      };
    },
    async acceptOffer(_standing, offerId, assignmentId, operationId) {
      seen.push({ kind: "accept", offerId, assignmentId, operationId });
      if (mode === "timeout-fail") {
        throw new DshPublicError(504, "GATEWAY_TIMEOUT");
      }
      return {
        value: { actorId: "captain-1", offerId, assignmentId, state: "REPLAYED" },
        expiresAt: clock + 60_000,
      };
    },
    async declineOffer(_standing, offerId, operationId) {
      seen.push({ kind: "decline", offerId, operationId });
      throw new Error("conflicting decline must not reach owner");
    },
  };

  // First mount: accept fails with unknown 504 outcome.
  const first = createCaptainDispatchAccess(standing, client, () => clock, shared.port);
  const firstFocus = first.focus(false, () => true);
  firstFocus.setActive(true);
  await settle();
  first.accept("offer-remount-1");
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(shared.backing.size, 1);
  firstFocus.dispose();

  // Simulate app restart / remount AFTER the offer expired AND disappeared from open_dispatch_offers
  // (e.g., because the first request actually committed on DSH).
  clock = Date.parse("2026-12-08T01:20:00Z");
  offers = [makeOffer("offer-other-2", "2026-12-08T01:30:00Z")];

  const second = createCaptainDispatchAccess(standing, client, () => clock, shared.port);
  const secondFocus = second.focus(false, () => true);
  secondFocus.setActive(true);
  await settle();
  let view = second.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.offers.length, 1);
  assert.equal(view.pendingRecovery?.offerId, "offer-remount-1");
  assert.equal(view.pendingRecovery?.operationId, seen[0].operationId);
  assert.equal(view.pendingRecovery?.assignmentId, seen[0].assignmentId);

  // Attempting to accept a different offer while unresolved must be refused without touching DSH.
  second.accept("offer-other-2");
  await settle();
  assert.equal(seen.length, 1);
  assert.ok(second.getSnapshot().actionError?.includes("معلقة"));
  assert.equal(second.getSnapshot().pendingRecovery?.offerId, "offer-remount-1");

  // Reconcile the disappeared/expired offer via recover(): replays exact original identity.
  mode = "replay";
  second.recover();
  await settle();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].offerId, "offer-remount-1");
  assert.equal(seen[1].operationId, seen[0].operationId);
  assert.equal(seen[1].assignmentId, seen[0].assignmentId);
  assert.equal(second.getSnapshot().pendingRecovery, null);
  assert.equal(shared.backing.size, 0);
  assert.ok(second.getSnapshot().actionFeedback?.includes("قبول"));
  secondFocus.dispose();
});

test("actor isolation prevents Captain B from seeing or mutating Captain A pending recovery, and corrupted journal refuses load", async () => {
  const clock = Date.parse("2026-12-08T01:05:00Z");
  const shared = createSharedRecoveryPort();
  const captainA = { actorId: "captain-a", status: "APPROVED", version: 1 };
  const captainB = { actorId: "captain-b", status: "APPROVED", version: 1 };

  const clientA = {
    async listOffers() {
      return { value: { actorId: "captain-a", items: [makeOffer("offer-cap-a1")] }, expiresAt: clock + 60_000 };
    },
    async acceptOffer() {
      throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    },
    async declineOffer() {
      throw new Error("unexpected");
    },
  };
  const clientB = {
    async listOffers() {
      return { value: { actorId: "captain-b", items: [makeOffer("offer-cap-b1")] }, expiresAt: clock + 60_000 };
    },
    async acceptOffer(_standing, offerId, assignmentId) {
      return { value: { actorId: "captain-b", offerId, assignmentId, state: "ASSIGNED" }, expiresAt: clock + 60_000 };
    },
    async declineOffer() {
      throw new Error("unexpected");
    },
  };

  const accessA = createCaptainDispatchAccess(captainA, clientA, () => clock, shared.port);
  const focusA = accessA.focus(false, () => true);
  focusA.setActive(true);
  await settle();
  accessA.accept("offer-cap-a1");
  await settle();
  assert.equal(accessA.getSnapshot().pendingRecovery?.offerId, "offer-cap-a1");
  focusA.dispose();

  // Captain B sharing the exact same device storage sees no pending recovery from Captain A.
  const accessB = createCaptainDispatchAccess(captainB, clientB, () => clock, shared.port);
  const focusB = accessB.focus(false, () => true);
  focusB.setActive(true);
  await settle();
  assert.equal(accessB.getSnapshot().kind, "ready");
  assert.equal(accessB.getSnapshot().pendingRecovery, null);
  accessB.accept("offer-cap-b1");
  await settle();
  assert.ok(accessB.getSnapshot().actionFeedback?.includes("قبول"));
  focusB.dispose();

  // Corrupt Captain A's journal entry: load refuses cleanly instead of silently discarding unknown state.
  const [onlyKey] = Array.from(shared.backing.keys());
  shared.backing.set(onlyKey, JSON.stringify({ actorId: "captain-other", offerId: "offer-cap-a1", kind: "accept", operationId: "op-12345678", assignmentId: "as-12345678" }));
  const corruptedA = createCaptainDispatchAccess(captainA, clientA, () => clock, shared.port);
  const corruptedFocus = corruptedA.focus(false, () => true);
  corruptedFocus.setActive(true);
  await settle();
  assert.equal(corruptedA.getSnapshot().kind, "unavailable");
  corruptedFocus.dispose();
});

test("definitive 409 conflict on recovery clears durable journal and decline preserves identity across blur", async () => {
  const clock = Date.parse("2026-12-08T01:05:00Z");
  const shared = createSharedRecoveryPort();
  const declineSeen = [];
  let failDeclineOnce = true;

  const client = {
    async listOffers() {
      return { value: { actorId: "captain-1", items: [makeOffer("offer-dec-001")] }, expiresAt: clock + 60_000 };
    },
    async acceptOffer() {
      throw new Error("unexpected");
    },
    async declineOffer(_standing, offerId, operationId) {
      declineSeen.push({ offerId, operationId });
      if (failDeclineOnce) {
        failDeclineOnce = false;
        throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      }
      throw new DshPublicError(409, "DISPATCH_CONFLICT");
    },
  };

  const access = createCaptainDispatchAccess(standing, client, () => clock, shared.port);
  const focus = access.focus(false, () => true);
  focus.setActive(true);
  await settle();

  access.decline("offer-dec-001");
  await settle();
  assert.equal(declineSeen.length, 1);
  assert.equal(shared.backing.size, 1);

  focus.setActive(false);
  focus.setActive(true);
  await settle();
  assert.equal(access.getSnapshot().pendingRecovery?.kind, "decline");

  access.recover();
  await settle();
  assert.equal(declineSeen.length, 2);
  assert.equal(declineSeen[0].operationId, declineSeen[1].operationId);
  assert.equal(access.getSnapshot().pendingRecovery, null);
  assert.equal(shared.backing.size, 0);
  assert.ok(access.getSnapshot().actionError?.includes("لم يعد"));
  focus.dispose();
});

test("active assignment suppresses offers and authoritatively settles matching pending accept recovery", async () => {
  const clock = Date.parse("2026-12-08T01:05:00Z");
  const shared = createSharedRecoveryPort();
  let active = null;
  let listCalls = 0;

  const client = {
    async getActiveAssignment() {
      return { value: { actorId: "captain-1", assignment: active }, expiresAt: clock + 60_000 };
    },
    async listOffers() {
      listCalls += 1;
      return { value: { actorId: "captain-1", items: [makeOffer("offer-settle-1")] }, expiresAt: clock + 60_000 };
    },
    async acceptOffer(_standing, _offerId, assignmentId) {
      // Simulate server committing the assignment while network drops before response returns.
      active = {
        assignmentId,
        orderId: "order-1001",
        offerId: "offer-settle-1",
        assignedByActorId: "captain-1",
        assignedAt: "2026-12-08T01:05:01Z",
      };
      throw new DshPublicError(504, "GATEWAY_TIMEOUT");
    },
    async declineOffer() {
      throw new Error("unexpected");
    },
  };

  const first = createCaptainDispatchAccess(standing, client, () => clock, shared.port);
  const firstFocus = first.focus(false, () => true);
  firstFocus.setActive(true);
  await settle();
  assert.equal(listCalls, 1);
  first.accept("offer-settle-1");
  await settle();
  assert.equal(shared.backing.size, 1);
  firstFocus.dispose();

  // On remount/refocus, getActiveAssignment proves the assignment committed:
  // durable journal is cleared, activeAssignment is exposed, and listOffers is suppressed.
  const second = createCaptainDispatchAccess(standing, client, () => clock, shared.port);
  const secondFocus = second.focus(false, () => true);
  secondFocus.setActive(true);
  await settle();
  const view = second.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.activeAssignment?.assignmentId, active.assignmentId);
  assert.equal(view.offers.length, 0);
  assert.equal(view.pendingRecovery, null);
  assert.equal(shared.backing.size, 0);
  assert.equal(listCalls, 1);
  secondFocus.dispose();
});

import assert from "node:assert/strict";
import test from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { createCaptainDispatchAccess } from "./dispatch-access.ts";

const standing = {
  actorId: "captain-1",
  status: "APPROVED",
  version: 1,
};

function makeOffer(id) {
  return {
    offerId: id,
    orderId: "order-1001",
    coarseDeliveryArea: "صنعاء — حدة",
    offeredAt: "2026-12-08T01:00:00Z",
    expiresAt: "2026-12-08T01:10:00Z",
  };
}

test("captain dispatch access loads offers, accepts/declines, handles 409 conflict, and clears on blur", async () => {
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
  await new Promise(r => setTimeout(r, 20));
  let view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.offers.length, 2);

  access.accept("offer-0001");
  await new Promise(r => setTimeout(r, 20));
  view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.offers.length, 1);
  assert.equal(view.offers[0].offerId, "offer-0002");
  assert.ok(view.actionFeedback?.includes("قبول"));

  conflictNext = true;
  access.accept("offer-0002");
  await new Promise(r => setTimeout(r, 20));
  view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.ok(view.actionError?.includes("لم يعد"));

  conflictNext = false;
  access.decline("offer-0002");
  await new Promise(r => setTimeout(r, 20));
  view = access.getSnapshot();
  assert.equal(view.kind, "ready");
  assert.equal(view.offers.length, 0);

  focus.setActive(false);
  assert.equal(access.getSnapshot().kind, "checking");
  focus.dispose();
});

test("captain dispatch access reuses original operationId/assignmentId on unknown failure retry and blocks expired offers", async () => {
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
            { ...makeOffer("offer-expired-1"), expiresAt: "2026-12-08T01:04:00Z" },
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
  await new Promise(r => setTimeout(r, 20));

  // Expired offer is rejected locally without touching the owner.
  access.accept("offer-expired-1");
  await new Promise(r => setTimeout(r, 20));
  assert.equal(seen.length, 0);
  assert.equal(access.getSnapshot().offers.length, 1);

  // Unknown 503 failure preserves original operationId and assignmentId for safe retry.
  access.accept("offer-retry-1");
  await new Promise(r => setTimeout(r, 20));
  assert.equal(seen.length, 1);
  access.accept("offer-retry-1");
  await new Promise(r => setTimeout(r, 20));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].operationId, seen[1].operationId);
  assert.equal(seen[0].assignmentId, seen[1].assignmentId);
  assert.equal(access.getSnapshot().offers.length, 0);
  focus.dispose();
});

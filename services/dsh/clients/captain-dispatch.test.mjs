import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acceptCurrentCaptainDispatchOffer,
  declineCurrentCaptainDispatchOffer,
  getCurrentCaptainActiveAssignment,
  listCurrentCaptainDispatchOffers,
  parseAcceptDispatchOfferReceipt,
  parseCaptainActiveAssignmentView,
  parseCaptainDispatchOfferList,
  parseDeclineDispatchOfferReceipt,
} from "./captain-dispatch.ts";

const bearer = Buffer.alloc(32, 5).toString("base64url");
const origin = "http://127.0.0.1:3212";

test("Captain dispatch parsers enforce actor, offer, assignment and coarse-area schema", () => {
  const list = {
    actorId: "captain-1",
    items: [{
      offerId: "offer-0001",
      orderId: "order-0001",
      coarseDeliveryArea: "Sana'a - Hadda",
      offeredAt: "2026-12-08T01:00:00Z",
      expiresAt: "2026-12-08T01:02:00Z",
    }],
  };
  assert.deepEqual(parseCaptainDispatchOfferList(list, "captain-1"), list);
  assert.throws(() => parseCaptainDispatchOfferList(list, "captain-2"), { status: 502 });
  assert.deepEqual(
    parseAcceptDispatchOfferReceipt({ actorId: "captain-1", offerId: "offer-0001", assignmentId: "assign-0001", state: "ASSIGNED" }, "captain-1", "offer-0001", "assign-0001").state,
    "ASSIGNED",
  );
  assert.deepEqual(
    parseDeclineDispatchOfferReceipt({ actorId: "captain-1", offerId: "offer-0001", state: "REPLAYED" }, "captain-1", "offer-0001").state,
    "REPLAYED",
  );
  assert.deepEqual(parseCaptainActiveAssignmentView({ actorId: "captain-1", assignment: null }, "captain-1"), {
    actorId: "captain-1",
    assignment: null,
  });
  const activeView = {
    actorId: "captain-1",
    assignment: {
      assignmentId: "assign-0001",
      orderId: "order-0001",
      offerId: "offer-0001",
      assignedByActorId: "captain-1",
      assignedAt: "2026-12-08T01:01:00Z",
    },
  };
  assert.deepEqual(parseCaptainActiveAssignmentView(activeView, "captain-1"), activeView);
  assert.throws(() => parseCaptainActiveAssignmentView(activeView, "captain-2"), { status: 502 });
  assert.throws(() => parseCaptainActiveAssignmentView({ actorId: "captain-1", assignment: { ...activeView.assignment, assignedAt: "2026-02-30T01:01:00Z" } }, "captain-1"), { status: 502 });
});

test("Captain dispatch client binds native GET/POST operations and conflict failures", async t => {
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = new URL(String(raw));
    if (url.pathname === "/v1/captains/me/active-assignment") {
      assert.equal(init.method, "GET");
      return Response.json({ actorId: "captain-1", assignment: null }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/v1/captains/me/dispatch-offers") {
      assert.equal(init.method, "GET");
      return Response.json({ actorId: "captain-1", items: [] }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/v1/captains/me/dispatch-offers/offer-0001/accept") {
      assert.equal(init.method, "POST");
      return Response.json({ actorId: "captain-1", offerId: "offer-0001", assignmentId: "assign-0001", state: "ASSIGNED" }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/v1/captains/me/dispatch-offers/offer-0002/decline") {
      return Response.json({ error: "DISPATCH_CONFLICT" }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    throw new Error("unexpected url " + url.pathname);
  });
  assert.equal((await getCurrentCaptainActiveAssignment(origin, bearer, "captain-1")).assignment, null);
  assert.deepEqual((await listCurrentCaptainDispatchOffers(origin, bearer, "captain-1")).items, []);
  assert.equal((await acceptCurrentCaptainDispatchOffer(origin, bearer, "captain-1", "offer-0001", "assign-0001", "op-acc-001")).state, "ASSIGNED");
  await assert.rejects(
    declineCurrentCaptainDispatchOffer(origin, bearer, "captain-1", "offer-0002", "op-dec-001"),
    { status: 409, code: "DISPATCH_CONFLICT" },
  );
});


test("dispatch owner wire boundary rejects malformed dates, identities, area and duplicate offers", () => {
  const offer = {
    offerId: "offer-0001", orderId: "order-0001", coarseDeliveryArea: "Area",
    offeredAt: "2026-02-28T10:00:00.000001Z", expiresAt: "2026-02-28T10:00:00.000002Z",
  };
  const read = items => parseCaptainDispatchOfferList({ actorId: "captain-1", items }, "captain-1");
  assert.deepEqual(read([offer]).items, [offer]);
  assert.deepEqual(read([{ ...offer, coarseDeliveryArea: "😀".repeat(120) }]).items[0].coarseDeliveryArea, "😀".repeat(120));
  for (const invalid of [
    { ...offer, offeredAt: "2026-02-30T10:00:00Z" },
    { ...offer, expiresAt: "2026-02-28T10:00:00.000001Z" },
    { ...offer, expiresAt: "2026-02-28T10:00:00Z" },
    { ...offer, offeredAt: "2026-02-28T10:00:00.0000001Z" },
    { ...offer, orderId: "order-0001\n" },
    { ...offer, coarseDeliveryArea: " Area" },
    { ...offer, coarseDeliveryArea: "A\u0085B" },
    { ...offer, coarseDeliveryArea: "A\ud800" },
    { ...offer, coarseDeliveryArea: "😀".repeat(121) },
  ]) assert.throws(() => read([invalid]), { status: 502 });
  assert.throws(() => read([offer, offer]), { status: 502 });
  assert.throws(() => parseAcceptDispatchOfferReceipt({ actorId: "", offerId: "bad", assignmentId: "bad", state: "ASSIGNED" }, "", "bad", "bad"), { status: 502 });
  assert.throws(() => parseDeclineDispatchOfferReceipt({ actorId: "", offerId: "bad", state: "DECLINED" }, "", "bad"), { status: 502 });
});

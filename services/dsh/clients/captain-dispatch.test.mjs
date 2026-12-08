import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acceptCurrentCaptainDispatchOffer,
  declineCurrentCaptainDispatchOffer,
  listCurrentCaptainDispatchOffers,
  parseAcceptDispatchOfferReceipt,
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
});

test("Captain dispatch client binds native GET/POST operations and conflict failures", async t => {
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = new URL(String(raw));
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
  assert.deepEqual((await listCurrentCaptainDispatchOffers(origin, bearer, "captain-1")).items, []);
  assert.equal((await acceptCurrentCaptainDispatchOffer(origin, bearer, "captain-1", "offer-0001", "assign-0001", "op-acc-001")).state, "ASSIGNED");
  await assert.rejects(
    declineCurrentCaptainDispatchOffer(origin, bearer, "captain-1", "offer-0002", "op-dec-001"),
    { status: 409, code: "DISPATCH_CONFLICT" },
  );
});

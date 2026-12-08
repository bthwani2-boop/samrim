import assert from "node:assert/strict";
import test from "node:test";
import {
  completeCurrentCaptainOrderPickup,
  completeMerchantStoreCustomerPickup,
  confirmMerchantStoreOrderHandoff,
  parseCompleteCaptainPickupReceipt,
  parseConfirmStoreHandoffReceipt,
  recordCurrentCaptainDeliveryOutcome,
} from "./order-fulfillment.ts";

const validBearer = Buffer.alloc(32, 7).toString("base64url");
const digest = "a".repeat(64);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

test("order-fulfillment SDK roundtrips handoff, captain pickup, delivery outcome, and customer pickup", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/v1/stores/store-1/orders/order-1/handoff-confirmations") {
        return jsonResponse({
          actorId: "merchant-1",
          storeId: "store-1",
          orderId: "order-1",
          assignmentId: "assign-0001",
          state: "HANDOFF_CONFIRMED",
        });
      }
      if (url.pathname === "/v1/captains/me/assignments/assign-0001/pickup") {
        return jsonResponse({ actorId: "captain-1", assignmentId: "assign-0001", state: "PICKED_UP" });
      }
      if (url.pathname === "/v1/captains/me/assignments/assign-0001/delivery-outcome") {
        return jsonResponse({
          actorId: "captain-1",
          assignmentId: "assign-0001",
          outcome: "DELIVERED",
          state: "DELIVERED",
        });
      }
      if (url.pathname === "/v1/stores/store-1/orders/order-2/customer-pickup") {
        return jsonResponse({
          actorId: "merchant-1",
          storeId: "store-1",
          orderId: "order-2",
          customerActorId: "cust-1",
          state: "PICKED_UP_BY_CUSTOMER",
        });
      }
      return jsonResponse({ error: "NOT_FOUND" }, 404);
    };

    const handoff = await confirmMerchantStoreOrderHandoff("http://127.0.0.1:3212", validBearer, "merchant-1", "store-1", "order-1", {
      assignmentId: "assign-0001",
      operationId: "op-handoff-1",
      itemCount: 3,
    });
    assert.equal(handoff.state, "HANDOFF_CONFIRMED");

    const pickup = await completeCurrentCaptainOrderPickup("http://127.0.0.1:3212", validBearer, "captain-1", "assign-0001", {
      operationId: "op-pickup-1",
      proofDigest: digest,
    });
    assert.equal(pickup.state, "PICKED_UP");

    const outcome = await recordCurrentCaptainDeliveryOutcome("http://127.0.0.1:3212", validBearer, "captain-1", "assign-0001", {
      outcome: "DELIVERED",
      operationId: "op-outcome-1",
      proofDigest: digest,
      notes: "delivered at door",
    });
    assert.equal(outcome.state, "DELIVERED");

    const custPickup = await completeMerchantStoreCustomerPickup("http://127.0.0.1:3212", validBearer, "merchant-1", "store-1", "order-2", {
      customerActorId: "cust-1",
      operationId: "op-cust-1",
      proofDigest: digest,
    });
    assert.equal(custPickup.state, "PICKED_UP_BY_CUSTOMER");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("order-fulfillment parsers reject actor or state tampering", () => {
  assert.throws(() =>
    parseConfirmStoreHandoffReceipt(
      { actorId: "other", storeId: "store-1", orderId: "order-1", assignmentId: "assign-0001", state: "HANDOFF_CONFIRMED" },
      "merchant-1",
      "store-1",
      "order-1",
      "assign-0001",
    ),
  );
  assert.throws(() =>
    parseCompleteCaptainPickupReceipt({ actorId: "captain-1", assignmentId: "assign-0001", state: "BAD" }, "captain-1", "assign-0001"),
  );
});

test("order-fulfillment rejects control characters in delivery notes before network", async () => {
  await assert.rejects(
    recordCurrentCaptainDeliveryOutcome("http://127.0.0.1:3212", validBearer, "captain-1", "assign-0001", {
      outcome: "DELIVERED",
      operationId: "op-outcome-2",
      proofDigest: digest,
      notes: "bad\ncontrol",
    }),
    (err) => err?.status === 400 && err?.code === "INVALID_REQUEST",
  );
});

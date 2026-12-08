import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptCurrentCaptainStoreInvitation,
  changeMerchantStoreCaptainMembership,
  declineCurrentCaptainStoreInvitation,
  inviteMerchantStoreCaptain,
  leaveCurrentCaptainStoreMembership,
  listCurrentCaptainStoreInvitations,
  listCurrentCaptainStoreMemberships,
} from "./store-captain-membership.ts";

const validBearer = Buffer.alloc(32, 9).toString("base64url");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

test("store-captain-membership SDK roundtrips invite, list, accept/decline, memberships, leave, and change", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/v1/stores/store-1/captain-invitations") {
        return jsonResponse({
          actorId: "merchant-1",
          storeId: "store-1",
          invitationId: "inv-00001",
          captainActorId: "captain-1",
          state: "INVITED",
        });
      }
      if (url.pathname === "/v1/captains/me/store-invitations") {
        return jsonResponse({
          actorId: "captain-1",
          items: [
            {
              invitationId: "inv-00001",
              storeId: "store-1",
              invitedByActorId: "merchant-1",
              labelName: "Store Alpha",
              invitedAt: "2026-12-08T01:00:00Z",
              expiresAt: "2026-12-09T01:00:00Z",
            },
          ],
        });
      }
      if (url.pathname === "/v1/captains/me/store-invitations/inv-00001/accept") {
        return jsonResponse({ actorId: "captain-1", invitationId: "inv-00001", state: "ACCEPTED" });
      }
      if (url.pathname === "/v1/captains/me/store-invitations/inv-00002/decline") {
        return jsonResponse({ actorId: "captain-1", invitationId: "inv-00002", state: "DECLINED" });
      }
      if (url.pathname === "/v1/captains/me/store-memberships") {
        return jsonResponse({
          actorId: "captain-1",
          items: [
            {
              storeId: "store-1",
              captainActorId: "captain-1",
              status: "ACTIVE",
              version: 1,
              sourceInvitationId: "inv-00001",
              updatedAt: "2026-12-08T01:05:00Z",
            },
          ],
        });
      }
      if (url.pathname === "/v1/captains/me/store-memberships/store-1/leave") {
        return jsonResponse({ actorId: "captain-1", storeId: "store-1", status: "LEFT", state: "LEFT" });
      }
      if (url.pathname === "/v1/stores/store-1/captain-memberships/captain-1") {
        return jsonResponse({
          actorId: "merchant-1",
          storeId: "store-1",
          captainActorId: "captain-1",
          newStatus: "SUSPENDED",
          state: "SUSPENDED",
        });
      }
      return jsonResponse({ error: "NOT_FOUND" }, 404);
    };

    const inv = await inviteMerchantStoreCaptain("http://127.0.0.1:3212", validBearer, "merchant-1", "store-1", {
      invitationId: "inv-00001",
      captainActorId: "captain-1",
      operationId: "op-inv-001",
      labelName: "Store Alpha",
      expiresAt: "2026-12-09T01:00:00Z",
    });
    assert.equal(inv.state, "INVITED");

    const list = await listCurrentCaptainStoreInvitations("http://127.0.0.1:3212", validBearer, "captain-1");
    assert.equal(list.items.length, 1);

    const acc = await acceptCurrentCaptainStoreInvitation("http://127.0.0.1:3212", validBearer, "captain-1", "inv-00001", "op-acc-001");
    assert.equal(acc.state, "ACCEPTED");

    const dec = await declineCurrentCaptainStoreInvitation("http://127.0.0.1:3212", validBearer, "captain-1", "inv-00002", "op-dec-001");
    assert.equal(dec.state, "DECLINED");

    const mems = await listCurrentCaptainStoreMemberships("http://127.0.0.1:3212", validBearer, "captain-1");
    assert.equal(mems.items[0]?.storeId, "store-1");

    const left = await leaveCurrentCaptainStoreMembership("http://127.0.0.1:3212", validBearer, "captain-1", "store-1", {
      expectedVersion: 1,
      operationId: "op-leave-1",
      reason: "relocating",
    });
    assert.equal(left.state, "LEFT");

    const changed = await changeMerchantStoreCaptainMembership("http://127.0.0.1:3212", validBearer, "merchant-1", "store-1", "captain-1", {
      expectedVersion: 1,
      newStatus: "SUSPENDED",
      operationId: "op-susp-01",
      reason: "shift pause",
    });
    assert.equal(changed.state, "SUSPENDED");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

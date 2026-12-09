import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptCurrentCaptainStoreInvitation,
  changeMerchantStoreCaptainMembership,
  createBrowserCaptainStoreMembership,
  createBrowserMerchantStoreCaptainMembership,
  declineCurrentCaptainStoreInvitation,
  inviteMerchantStoreCaptain,
  leaveCurrentCaptainStoreMembership,
  listCurrentCaptainStoreInvitations,
  listCurrentCaptainStoreMemberships,
  parseCaptainStoreInvitationList,
  parseCaptainStoreMembershipList,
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


test("membership projection cannot publish another actor, duplicates or invalid owner times", () => {
  const actorId = "captain-1";
  const membership = {storeId:"store-1",captainActorId:actorId,status:"ACTIVE",version:1,
    sourceInvitationId:"inv-00001",updatedAt:"2026-12-08T01:05:00.000001Z"};
  const invitation = {invitationId:"inv-00001",storeId:"store-1",invitedByActorId:"merchant-1",
    labelName:"Store Alpha",invitedAt:"2026-12-08T01:00:00.000001Z",expiresAt:"2026-12-08T01:00:00.000002Z"};
  const rejects = fn => assert.throws(fn, err => err.status === 502);
  for (const items of [
    [{...membership,captainActorId:"captain-foreign"}],
    [membership,{...membership}],
    [membership,{...membership,storeId:"store-2"}],
    [{...membership,updatedAt:"2026-02-30T01:00:00Z"}],
    [{...membership,updatedAt:"2026-12-08T01:00:00.0000001Z"}],
  ]) rejects(() => parseCaptainStoreMembershipList({actorId,items},actorId));
  for (const items of [
    [invitation,{...invitation,storeId:"store-2"}],
    [invitation,{...invitation,invitationId:"inv-00002"}],
    [{...invitation,expiresAt:invitation.invitedAt}],
    [{...invitation,expiresAt:"2026-12-08T04:00:00.000001+03:00"}],
    [{...invitation,expiresAt:"2026-12-08T01:00:00Z"}],
    [{...invitation,expiresAt:"2026-12-08"}],
    [{...invitation,expiresAt:"2026-12-08T24:00:00Z"}],
    [{...invitation,expiresAt:"2026-12-08T01:00:00.0000001Z"}],
    [{...invitation,labelName:"\uD800Alpha"}],
  ]) rejects(() => parseCaptainStoreInvitationList({actorId,items},actorId));
  const accepted = parseCaptainStoreInvitationList({actorId,items:[invitation]},actorId);
  assert.deepEqual(accepted.items,[invitation]);
  assert.ok(Object.isFrozen(accepted.items[0]));
  const valid = parseCaptainStoreMembershipList({actorId,items:[membership,{...membership,storeId:"store-2",sourceInvitationId:"inv-00002"}]},actorId);
  assert.equal(valid.items.length,2);
});

test("membership commands reject inconsistent receipt state and malformed caller data", async t => {
  const origin = "http://127.0.0.1:3212";
  const input = {expectedVersion:1,newStatus:"SUSPENDED",operationId:"op-susp-02",reason:"shift pause"};
  let requests=0;
  t.mock.method(globalThis,"fetch", async () => {
    requests++;
    return jsonResponse({actorId:"merchant-1",storeId:"store-1",captainActorId:"captain-1",newStatus:"SUSPENDED",state:"ACTIVE"});
  });
  await assert.rejects(changeMerchantStoreCaptainMembership(origin,validBearer,"merchant-1","store-1","captain-1",input),e=>e.status===502);
  for (const invalid of [
    {...input,reason:"\uD800invalid"},
    {...input,reason:"\u0085untrimmed"},
    {...input,unexpected:true},
  ]) await assert.rejects(changeMerchantStoreCaptainMembership(origin,validBearer,"merchant-1","store-1","captain-1",invalid),e=>e.status===400);
  for (const expiresAt of ["2026-12-08","2026-02-30T01:00:00Z","2026-12-08T24:00:00Z"]) {
    await assert.rejects(inviteMerchantStoreCaptain(origin,validBearer,"merchant-1","store-1",{
      invitationId:"inv-00003",captainActorId:"captain-1",operationId:"op-inv-003",labelName:"Alpha",expiresAt,
    }),e=>e.status===400);
  }
  assert.equal(requests,1);
});

for (const role of ["captain", "merchant"]) {
  test(`browser ${role} membership operations preserve exact grants, receipt and dispatch identity`, async t => {
    const identity = "http://identity.bthwani.localhost:3211";
    const dsh = "http://dsh.bthwani.localhost:3212";
    const actorId = role + "-1";
    const familyId = "12345678-1234-4234-8234-123456789abc";
    const sessionExpiresAt = new Date(Date.now() + 60000).toISOString();
    const session = {actorId,role,familyId,sessionExpiresAt};
    const grant = Buffer.alloc(68,7).toString("base64url");
    const previous = Object.getOwnPropertyDescriptor(globalThis,"location");
    Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:role === "captain" ? "http://captain.bthwani.localhost:8083" : "http://merchant.bthwani.localhost:8082"}});
    t.after(() => previous ? Object.defineProperty(globalThis,"location",previous) : Reflect.deleteProperty(globalThis,"location"));
    const make = role === "captain" ? createBrowserCaptainStoreMembership : createBrowserMerchantStoreCaptainMembership;
    const client = make(identity,dsh,session);
    const signal = new AbortController().signal;
    const invite = {invitationId:"inv-00001",captainActorId:"captain-1",operationId:"op-invite-1",labelName:"Alpha",expiresAt:"2026-12-09T01:00:00.123456789Z"};
    const leave = {expectedVersion:1,operationId:"op-leave-1",reason:"relocating"};
    const change = {...leave,newStatus:"SUSPENDED"};
    const membership = {storeId:"store-1",captainActorId:"captain-1",status:"ACTIVE",version:1,sourceInvitationId:"inv-00001",updatedAt:"2026-12-08T01:00:00Z"};
    const invitation = {invitationId:"inv-00001",storeId:"store-1",invitedByActorId:"merchant-1",labelName:"Alpha",invitedAt:"2026-12-08T01:00:00Z",expiresAt:"2026-12-09T01:00:00Z"};
    let dispatches=0, calls=0, observations=0, mode="ok";
    const dispatch = () => { dispatches++; };
    const rows = role === "captain" ? [
      ["listCurrentCaptainStoreInvitations","GET","/v1/captains/me/store-invitations",undefined,{actorId,items:[invitation]},()=>client.listInvitations(signal)],
      ["listCurrentCaptainStoreMemberships","GET","/v1/captains/me/store-memberships",undefined,{actorId,items:[membership]},()=>client.listMemberships(signal)],
      ["acceptCurrentCaptainStoreInvitation","POST","/v1/captains/me/store-invitations/inv-00001/accept",{operationId:"op-accept-1"},{actorId,invitationId:"inv-00001",state:"ACCEPTED"},()=>client.acceptInvitation(signal,"inv-00001","op-accept-1",dispatch)],
      ["declineCurrentCaptainStoreInvitation","POST","/v1/captains/me/store-invitations/inv-00001/decline",{operationId:"op-decline-1"},{actorId,invitationId:"inv-00001",state:"DECLINED"},()=>client.declineInvitation(signal,"inv-00001","op-decline-1",dispatch)],
      ["leaveCurrentCaptainStoreMembership","POST","/v1/captains/me/store-memberships/store-1/leave",leave,{actorId,storeId:"store-1",status:"LEFT",state:"LEFT"},()=>client.leaveMembership(signal,"store-1",leave,dispatch)],
    ] : [
      ["inviteMerchantStoreCaptain","POST","/v1/stores/store-1/captain-invitations",invite,{actorId,storeId:"store-1",captainActorId:"captain-1",invitationId:"inv-00001",state:"INVITED"},()=>client.invite(signal,"store-1",invite,dispatch)],
      ["changeMerchantStoreCaptainMembership","PATCH","/v1/stores/store-1/captain-memberships/captain-1",change,{actorId,storeId:"store-1",captainActorId:"captain-1",newStatus:"SUSPENDED",state:"SUSPENDED"},()=>client.change(signal,"store-1","captain-1",change,dispatch)],
    ];
    let row;
    t.mock.method(globalThis,"fetch",async (input,init) => {
      const url = String(input);
      if(url === identity+"/v1/browser/sessions/current") {
        observations++;
        return jsonResponse({enabled:true,renewalRequired:false,session:{actorId,role,sessionExpiresAt},familyId:mode==="replaced" ? "12345678-1234-4234-8234-123456789abd" : familyId});
      }
      if(url === identity+"/v1/browser/sessions/owner-grant") {
        assert.equal(init.headers["X-Bthwani-Owner-Operation"],row[0]);
        assert.equal(init.headers["X-Session-Context"],role+":"+actorId+":"+familyId);
        return jsonResponse({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
      }
      calls++;
      assert.equal(url,dsh+row[2]);
      assert.equal(init.method,row[1]);
      assert.equal(init.credentials,"omit");
      assert.equal(init.headers.Authorization,"Bearer "+grant);
      assert.deepEqual(init.body===undefined?undefined:JSON.parse(init.body),row[3]);
      if(mode==="conflict") return jsonResponse({error:"MEMBERSHIP_CONFLICT"},409);
      if(mode==="unknown") throw new Error("network interrupted");
      if(mode==="malformed") return jsonResponse({...row[4],actorId:"foreign-1"});
      if(mode==="replace-after") mode="replaced";
      return jsonResponse(row[4]);
    });
    for (row of rows) {
      const result = await row[5]();
      assert.deepEqual(result.value,row[4]);
    }
    assert.equal(calls,rows.length);
    assert.equal(observations,rows.length*2);
    assert.equal(dispatches,rows.filter(r=>r[1]!=="GET").length);
    row = rows.at(-1);
    if(role==="merchant") {
      const mutable={...change};
      const pending=client.change(signal,"store-1","captain-1",mutable,dispatch);
      mutable.reason="changed after validation";
      assert.deepEqual((await pending).value,row[4]);
    }
    mode="conflict";
    await assert.rejects(row[5](),e=>e.status===409 && e.code==="MEMBERSHIP_CONFLICT" && e.settledExpiresAt===Date.parse(sessionExpiresAt));
    mode="malformed";
    await assert.rejects(row[5](),e=>e.code==="OPERATION_RESULT_UNKNOWN");
    mode="unknown";
    await assert.rejects(row[5](),e=>e.code==="OPERATION_RESULT_UNKNOWN");
    mode="replace-after";
    await assert.rejects(row[5](),e=>e.code==="OPERATION_RESULT_UNKNOWN");
    const before = calls, beforeDispatch=dispatches;
    await assert.rejects(row[5](),e=>e.code==="SESSION_CONTEXT_CHANGED");
    assert.equal(calls,before);
    assert.equal(dispatches,beforeDispatch);
  });
}

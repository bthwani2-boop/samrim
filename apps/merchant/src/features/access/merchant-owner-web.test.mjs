import assert from "node:assert/strict";
import { test } from "node:test";
import { directMerchantAgreement, readBrowserAdmission, readBrowserStanding, requestMerchantOwnerDocument } from "./merchant-owner-web.ts";

function browser(t, onLock = () => {}) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { locks: { request: async (_name, options, run) => {
      onLock();
      assert.equal(options.mode, "shared");
      options.signal.throwIfAborted();
      return run();
    } } },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  });
  const controller = new AbortController();
  return (method) => requestMerchantOwnerDocument({
    query: new URLSearchParams({ catalog: "store-a" }), actorId: "merchant-fixture",
    method, signal: controller.signal,
  });
}

test("Merchant browser discards response headers arriving at the elapsed request cutoff", async (t) => {
  const read = browser(t);
  let now = 0;
  let cancelled = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now = 20000;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
  await assert.rejects(read("GET"), { code: "OWNER_NETWORK_UNAVAILABLE" });
  assert.equal(cancelled, 1);
});

test("Merchant browser mutation acknowledgements arriving after the elapsed cutoff stay unknown", async (t) => {
  const read = browser(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now = 19000;
    const bytes = new TextEncoder().encode('{"done":true}');
    return new Response(new ReadableStream({
      pull(controller) {
        now = 20001;
        controller.enqueue(bytes);
        controller.close();
      },
    }, { highWaterMark: 0 }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
  await assert.rejects(read("PATCH"), { code: "OPERATION_RESULT_UNKNOWN" });
});

test("Merchant browser preserves an admissible private reply before the cutoff", async (t) => {
  const read = browser(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now = 19999;
    return Response.json({ catalog: [] }, { headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await read("GET"), { status: 200, document: { catalog: [] } });
});

test("Merchant browser actor admission matches the Identity byte and scalar contract before locking or dispatch", async t => {
  let locks = 0;
  browser(t, () => { locks++; });
  let calls = 0;
  let encoded;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    encoded = new Headers(init.headers).get("X-Merchant-Context");
    return Response.json({ catalog: [] }, { headers: { "Cache-Control": "no-store" } });
  });
  const send = actorId => requestMerchantOwnerDocument({
    query: new URLSearchParams({ catalog: "store-a" }), actorId, method: "GET",
    signal: new AbortController().signal,
  });
  for (const invalid of ["", " actor", "actor ", "a\u0000b", "a\u0085b", "\ud800", "a".repeat(129), "界".repeat(43), "🙂".repeat(33)]) {
    await assert.rejects(send(invalid), { status: 403, code: "MERCHANT_CONTEXT_CHANGED" });
    assert.equal(calls, 0);
    assert.equal(locks, 0);
  }
  for (const valid of ["actor", "界".repeat(42) + "ab", "🙂".repeat(32), "\ufeffactor", "a b", "مستخدم"]) {
    assert.deepEqual(await send(valid), { status: 200, document: { catalog: [] } });
    assert.equal(encoded, encodeURIComponent(valid));
  }
  assert.equal(calls, 6);
  assert.equal(locks, 6);
});

test("direct Merchant financial read and write use the admitted Identity family without a relay", async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211", dsh = "http://dsh.bthwani.localhost:3212", wlt = "http://wlt.bthwani.localhost:3213";
  const actorId = "merchant-a", storeId = "store-a";
  const family = "11111111-1111-4111-a111-111111111111", successor = "22222222-2222-4222-a222-222222222222";
  const session = { actorId, role: "merchant", sessionExpiresAt: new Date(Date.now()+60000).toISOString() };
  const stores = { actorId, stores: [{ id: storeId, name: "متجر", relation: "DIRECT", published: false }] };
  const command = { version: 1, proposalOperationId: "proposal-001", operationId: "decision-001", decision: "ACCEPTED", reason: "accepted" };
  const receipt = { storeId, version: 1, proposalOperationId: command.proposalOperationId, operationId: command.operationId, state: "RECORDED" };
  const grant = Buffer.alloc(68,7).toString("base64url");
  const signal = () => new AbortController().signal;
  const reply = value => Response.json(value,{headers:{"Cache-Control":"no-store"}});
  const operations = [], writes = [];
  let currentFamily = family, mode = "normal";
  t.mock.method(globalThis,"fetch",async (raw, init) => {
    const url = String(raw);
    assert.ok(url.startsWith("http://"));
    if (url === identity+"/v1/browser/sessions/current") return reply({ enabled: true, renewalRequired: false, session, familyId: currentFamily });
    if (url === identity+"/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"],"merchant:"+actorId+":"+family);
      return reply({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(init.credentials,"omit");
    assert.equal(init.headers.Authorization,"Bearer "+grant);
    if (url === dsh+"/v1/stores/mine") return reply(stores);
    const route = wlt+"/v1/merchants/stores/"+storeId+"/commercial-agreement";
    if (url === route) return reply({storeId,proposal:null});
    assert.equal(url,route+"/decisions");
    assert.equal(init.method,"POST");
    writes.push(JSON.parse(init.body));
    if (mode === "lost") throw Error("response lost after owner command");
    if (mode === "replace") currentFamily=successor;
    return reply({...receipt,state:mode==="retry"?"REPLAYED":"RECORDED"});
  });
  const admission = await readBrowserAdmission(signal());
  assert.deepEqual(admission.session,{...session,familyId:family});
  assert.deepEqual(await readBrowserStanding(actorId,signal(),admission.session),stores);
  const owner = directMerchantAgreement(actorId,admission.session);
  const readback = await owner.review(storeId,signal());
  assert.deepEqual(readback.value,{storeId,proposal:null});
  assert.equal(readback.expiresAt,Date.parse(admission.session.sessionExpiresAt));
  assert.deepEqual(await owner.decide(storeId,command,signal(),()=>true),receipt);
  mode="lost";
  await assert.rejects(owner.decide(storeId,command,signal(),()=>true),{outcome:"UNCONFIRMED"});
  mode="retry";
  assert.equal((await owner.decide(storeId,command,signal(),()=>true)).state,"REPLAYED");
  mode="replace";
  await assert.rejects(owner.decide(storeId,command,signal(),()=>true),{outcome:"UNCONFIRMED"});
  await assert.rejects(owner.decide(storeId,command,signal(),()=>true),{outcome:"NOT_SENT"});
  assert.equal(writes.length,4);
  assert.deepEqual(writes, Array.from({ length: 4 }, () => command));
  assert.deepEqual(operations.slice(0,2),["listCurrentMerchantStores","getOwnedMerchantCommercialAgreementReview"]);
  assert.ok(operations.slice(2).every(op=>op==="recordIsolatedMerchantAgreementDecision"));
  assert.throws(()=>directMerchantAgreement(actorId,session),{status:401});
  await assert.rejects(requestMerchantOwnerDocument({query:new URLSearchParams({agreement:storeId}),actorId,method:"GET",signal:signal()}),{code:"OWNER_UNAVAILABLE"});
});

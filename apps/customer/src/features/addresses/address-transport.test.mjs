import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { createNativeAddressTransport, runAddressOperation } from "./address-operations.ts";
import { readVerifiedAddress, readVerifiedAddresses, readVerifiedDeliveryServiceability, verifyAddressSession, writeVerifiedAddress } from "./address-transport.web.ts";

const actor = "fixture-customer";
const id = "addr-" + "1".repeat(32);
const store = "store-a";
const change = { cityId: "sanaa", label: "Home", details: "Synthetic address", latitude: 15.3, longitude: 44.2, expectedVersion: 0 };
const { expectedVersion: _expectedVersion, ...fields } = change;
const address = { id, ...fields, version: 1 };
const signal = () => AbortSignal.timeout(8000);
const session = (actorId = actor) => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });

test("direct address list, detail, serviceability and save bind the initiating browser family", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211/v1/browser/sessions/";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const family = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const principal = session();
  const calls = [];
  let current = family, mode = "ready", observations = 0;
  const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(!url.startsWith("/api/"), "direct address reached a BFF");
    if (url === identity + "current") {
      observations++;
      return reply({ enabled: true, renewalRequired: current === replacement, familyId: current, session: principal });
    }
    if (url === identity + "owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actor + ":" + family);
      return reply({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    calls.push([url, init.method]);
    if (mode === "network") throw new Error("synthetic lost response");
    if (mode === "denied") return reply({ error: "UNAUTHORIZED_OR_OWNER_UNAVAILABLE" }, 401);
    if (mode === "replaced-read") current = replacement;
    if (url === dsh + "/v1/addresses") return reply({ actorId: actor, items: [address] });
    if (url === dsh + "/v1/carts/" + store + "/serviceability?addressId=" + id)
      return reply({ actorId: actor, storeId: store, addressId: id, status: "UNAVAILABLE" });
    assert.equal(url, dsh + "/v1/addresses/" + id);
    if (init.method === "PUT") {
      assert.deepEqual(JSON.parse(init.body), change);
      if (mode === "conflict") return reply({ error: "ADDRESS_VERSION_CONFLICT" }, 409);
      if (mode === "replaced") current = replacement;
      return reply({ actorId: actor, address, replay: false });
    }
    if (mode === "missing") return reply({ error: "ADDRESS_NOT_FOUND" }, 404);
    return reply({ actorId: actor, address });
  });
  const list = await readVerifiedAddresses(signal());
  assert.equal(list.familyId, family);
  assert.deepEqual(list.page.items, [address]);
  assert.deepEqual((await readVerifiedAddress(signal(), actor, id, family)).address, address);
  const beforeVerification = observations;
  await assert.rejects(verifyAddressSession(signal(), actor, undefined), { code: "UNAUTHORIZED" });
  assert.equal(observations, beforeVerification, "unbound checkout must not observe or renew Identity");
  await assert.rejects(readVerifiedAddresses(signal(), actor, undefined, undefined), { code: "UNAUTHORIZED" });
  await assert.rejects(readVerifiedDeliveryServiceability(actor, store, id, signal(), undefined), { code: "UNAUTHORIZED" });
  assert.equal(observations, beforeVerification, "missing checkout family must fail before Identity or DSH reads");
  assert.equal((await verifyAddressSession(signal(), actor, family)).familyId, family);
  assert.equal(observations, beforeVerification + 1, "checkout verifies the initiating family without renewal");
  assert.deepEqual((await readVerifiedAddresses(signal(), actor, undefined, family)).page.items, [address]);
  assert.equal((await readVerifiedDeliveryServiceability(actor, store, id, signal(), family)).value.status, "UNAVAILABLE");
  assert.deepEqual(await writeVerifiedAddress(actor, id, change, signal(), family), { actorId: actor, address, replay: false });
  let before = observations;
  mode = "missing";
  await assert.rejects(readVerifiedAddress(signal(), actor, id, family), { code: "ADDRESS_NOT_FOUND", settledExpiresAt: Date.parse(principal.sessionExpiresAt) });
  assert.equal(observations - before, 3, "missing address retains SDK settlement");
  before = observations;
  mode = "conflict";
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "ADDRESS_VERSION_CONFLICT" });
  assert.equal(observations - before, 3, "one renewal, one grant admission, one SDK settlement");
  before = observations;
  mode = "denied";
  await assert.rejects(readVerifiedAddress(signal(), actor, id, family), { code: "OWNER_UNAVAILABLE" });
  assert.equal(observations - before, 3, "DSH denial does not trigger another Identity observation");
  before = observations;
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(observations - before, 3, "owner denial cannot clear a dispatched write");
  before = observations;
  mode = "network";
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(observations - before, 3, "uncertain write is settled only once");
  before = observations;
  mode = "replaced-read";
  await assert.rejects(readVerifiedAddresses(signal(), actor, undefined, family), { code: "UNAUTHORIZED" });
  assert.equal(observations - before, 3, "SDK detects replacement without another observation");
  current = family;
  before = observations;
  mode = "replaced";
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(observations - before, 3, "replacement after dispatch cannot convert unknown write into rejection");
  const count = calls.length;
  await assert.rejects(verifyAddressSession(signal(), actor, family), { code: "UNAUTHORIZED" });
  await assert.rejects(readVerifiedAddresses(signal(), actor, undefined, family), { code: "UNAUTHORIZED" });
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "UNAUTHORIZED" });
  assert.equal(calls.length, count);
});

test("address lifetime refuses late dispatch and late receipt before timer callback", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  await assert.rejects(runAddressOperation(signal(), "save", async (_signal, dispatch) => {
    now += 15000;
    dispatch();
    assert.fail("late address mutation dispatched");
  }), { code: "OWNER_UNAVAILABLE" });
  now = 100;
  await assert.rejects(runAddressOperation(signal(), "save", async (_signal, dispatch) => {
    dispatch();
    now += 15000;
    return { actorId: actor, address, replay: false };
  }), { code: "OPERATION_RESULT_UNKNOWN" });
});

test("native address admission rejects malformed proof and browser-family evidence before all owner reads and writes", async () => {
  let calls = 0, current = session();
  const transport = createNativeAddressTransport({
    origin: "http://127.0.0.1:3212",
    readAdmission: async () => ({ enabled: true, session: current }),
    withRead: async () => { calls++; throw new Error("must not reach owner"); },
  });
  for (const [proof, expected, code] of [
    [{ ...session(), sessionExpiresAt: "2099-01-01" },actor,"OWNER_UNAVAILABLE"],
    [{ ...session(), actorId: " malformed" },undefined,"OWNER_UNAVAILABLE"],
    [{ ...session(), familyId: "12345678-1234-4234-8234-123456789abc" },actor,"UNAUTHORIZED"],
  ]) {
    current=proof;
    await assert.rejects(transport.verifyAddressSession(signal(),expected,undefined),{code});
    await assert.rejects(transport.readVerifiedAddresses(signal(),expected),{code});
  }
  current={...session(),familyId:"12345678-1234-4234-8234-123456789abc"};
  await assert.rejects(transport.writeVerifiedAddress(actor,id,change,signal()),{code:"UNAUTHORIZED"});
  assert.equal(calls,0);
});

test("native address cannot dispatch after the original admission expires while awaiting the credential owner",async t=>{
  const now=Date.now(),expiresAt=now+1000;
  let wall=now;
  t.mock.method(Date,"now",()=>wall);
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("expired address dispatched"));
  const transport=createNativeAddressTransport({
    origin:"http://127.0.0.1:3212",
    readAdmission:async()=>({enabled:true,session:{...session(),sessionExpiresAt:new Date(expiresAt).toISOString()}}),
    withRead:async (_signal,read)=>{wall=expiresAt;return {kind:"ready",value:await read("synthetic",actor),expiresAt:expiresAt+1000};},
  });
  await assert.rejects(transport.writeVerifiedAddress(actor,id,change,signal()),{code:"UNAUTHORIZED"});
  assert.equal(fetch.mock.callCount(),0);
});

test("missing admitted native DSH endpoint never acquires credentials or dispatches address operations", async () => {
  const transport = createNativeAddressTransport({
    origin: null, readAdmission: async () => assert.fail("unconfigured owner acquired identity"),
    withRead: async () => assert.fail("unconfigured owner acquired credentials"),
  });
  await assert.rejects(transport.readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(transport.readVerifiedAddress(signal(), actor, id), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(transport.writeVerifiedAddress(actor, id, change, signal()), { code: "OWNER_UNAVAILABLE" });
});

test("native address cannot turn a locally constructed failure into owner refusal evidence", async t => {
  const expiry = Date.now() + 60000;
  let code = "CITY_UNAVAILABLE", status = 404;
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: code }, { status, headers: { "Cache-Control": "no-store" } }));
  const transport = createNativeAddressTransport({
    origin: "http://127.0.0.1:3212",
    readAdmission: async () => ({ enabled: true, session: { ...session(), sessionExpiresAt: new Date(expiry).toISOString() } }),
    withRead: async (_signal, read) => {
      try { return { kind: "ready", value: await read(Buffer.alloc(32, 14).toString("base64url"), actor), expiresAt: expiry }; }
      catch { return { kind: "settled-error", error: new DshPublicError(status, code, expiry), expiresAt: expiry }; }
    },
  });
  await assert.rejects(transport.writeVerifiedAddress(actor, id, change, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  code = "ADDRESS_NOT_FOUND";
  await assert.rejects(transport.readVerifiedAddress(signal(), actor, id), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(runAddressOperation(signal(), "save", async (_signal, dispatch) => {
    dispatch();
    throw new DshPublicError(409, "ADDRESS_VERSION_CONFLICT", expiry);
  }), { code: "OPERATION_RESULT_UNKNOWN" });
});

test("native missing address retains the original settled expiry, never a fresh Identity observation", async () => {
  const before = Date.now() + 60000;
  const settled = before - 30000;
  let reads = 0;
  const transport = createNativeAddressTransport({
    origin: "http://127.0.0.1:3212",
    readAdmission: async () => { reads++; return { enabled: true, session: { ...session(), sessionExpiresAt: new Date(before).toISOString() } }; },
    withRead: async (_signal, read) => {
      try {
        return { kind: "ready", value: await read(Buffer.alloc(32, 14).toString("base64url"), actor), expiresAt: settled };
      } catch (error) { return { kind: "settled-error", error, expiresAt: settled }; }
    },
  });
  // The native SDK request rejects through the real HTTP parser.
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: "ADDRESS_NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  try {
    await assert.rejects(transport.readVerifiedAddress(signal(), actor, id), error => {
      assert.ok(error instanceof DshPublicError);
      assert.equal(error.code, "ADDRESS_NOT_FOUND");
      assert.equal(error.settledExpiresAt, settled);
      return true;
    });
    assert.equal(reads, 1);
  } finally { globalThis.fetch = oldFetch; }
});

test("native address dispatch and settlement respect Identity's independently observed time", async t=>{
  const {createIdentityExpiryClock,parseVerifiedIdentitySession}=await import("@bthwani/identity");
  for(const phase of ["dispatch","settlement"])await t.test(phase,async t=>{
    const start=Date.now();let wall=start,elapsed=100,sent=0;
    t.mock.method(Date,"now",()=>wall);t.mock.method(performance,"now",()=>elapsed);
    const source=createIdentityExpiryClock();
    const proof=parseVerifiedIdentitySession({...session(),sessionExpiresAt:new Date(start+15000).toISOString()},source);
    wall=start+10000;source();wall=start;
    t.mock.method(globalThis,"fetch",async()=>{
      sent++;
      if(phase==="settlement")elapsed+=5001;
      return Response.json({actorId:actor,address,replay:false},{headers:{"Cache-Control":"no-store"}});
    });
    const transport=createNativeAddressTransport({origin:"http://127.0.0.1:3212",
      readAdmission:async()=>({enabled:true,session:proof}),withRead:async(_signal,read)=>{
        if(phase==="dispatch")elapsed+=5001;
        return {kind:"ready",value:await read(Buffer.alloc(32,14).toString("base64url"),actor),expiresAt:start+60000};
      }});
    await assert.rejects(transport.writeVerifiedAddress(actor,id,change,signal()),{code:phase==="dispatch"?"UNAUTHORIZED":"OPERATION_RESULT_UNKNOWN"});
    assert.equal(sent,phase==="dispatch"?0:1);
  });
});

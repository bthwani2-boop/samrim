import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readNativeCustomerAdmission } from "../access/customer-owner-session.ts";
import { createCartDirectoryTransport, createNativeCartDirectoryTransport } from "./cart-directory-operations.ts";
import { isCartDirectoryConfigured, readVerifiedCartDirectory, verifyCartDirectorySession } from "./cart-directory-transport.web.ts";

const actorId = "synthetic-customer";
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const page = { actorId, carts: [{ storeId: "store-b", storeName: "Synthetic Store", version: 1, lineCount: 1 }] };
const signal = () => AbortSignal.timeout(5000);
const principal = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() });
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
function fixture(t) {
  const old = Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://customer.bthwani.localhost:8081"}});
  t.after(()=>old?Object.defineProperty(globalThis,"location",old):Reflect.deleteProperty(globalThis,"location"));
  const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const session=principal();
  const grant=Buffer.alloc(68,7).toString("base64url");
  let family=familyId, mode="valid", enabled=true;
  const ownerCalls=[], operations=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identityOrigin+"/v1/browser/sessions/current") {
      assert.equal(init.credentials,"include");
      return json(enabled?{enabled:true,renewalRequired:false,session,familyId:family}:{enabled:false,renewalRequired:false,session:null,familyId:null});
    }
    if(url===identityOrigin+"/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"],"customer:"+actorId+":"+familyId);
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.ok(url===dshOrigin+"/v1/carts"||url===dshOrigin+"/v1/carts?after=store-a");
    assert.equal(init.method,"GET"); assert.equal(init.credentials,"omit");
    assert.equal(init.redirect,"error"); assert.equal(init.headers.Authorization,"Bearer "+grant);
    ownerCalls.push(url);
    if(mode==="replace") family=replacement;
    if(mode==="denied") return json({error:"UNAUTHORIZED"},401);
    if(mode==="foreign") return json({...page,actorId:"other"});
    return json(page);
  });
  return {session,ownerCalls,operations,mode:v=>{mode=v;},disable:()=>{enabled=false;},replace:()=>{family=replacement;}};
}
test("directory reads the direct DSH operation with an exact family and bounded expiry",async t=>{
  const f=fixture(t);
  const result=await readVerifiedCartDirectory(signal());
  assert.deepEqual(result.value,page); assert.equal(result.familyId,familyId);
  assert.ok(result.expiresAt>Date.now()&&result.expiresAt<=Date.parse(f.session.sessionExpiresAt));
  assert.equal((await verifyCartDirectorySession(signal(),actorId,familyId)).familyId,familyId);
  assert.deepEqual((await readVerifiedCartDirectory(signal(),"store-a",actorId,familyId)).value,page);
  assert.deepEqual(f.operations,["listCurrentCustomerCarts","listCurrentCustomerCarts"]);
  const count=f.ownerCalls.length;
  await assert.rejects(readVerifiedCartDirectory(signal(),"../store"),{code:"INVALID_REQUEST"});
  await assert.rejects(readVerifiedCartDirectory(signal(),undefined,actorId),{code:"UNAUTHORIZED"});
  f.replace();
  await assert.rejects(readVerifiedCartDirectory(signal(),undefined,actorId,familyId),{code:"UNAUTHORIZED"});
  assert.equal(f.ownerCalls.length,count);
});
test("directory owner denial and foreign receipts cannot manufacture a successful or signed-out result",async t=>{
  const f=fixture(t);
  f.mode("foreign"); await assert.rejects(readVerifiedCartDirectory(signal()),{code:"OWNER_UNAVAILABLE"});
  f.mode("denied"); await assert.rejects(readVerifiedCartDirectory(signal()),{code:"OWNER_UNAVAILABLE"});
  f.mode("replace"); await assert.rejects(readVerifiedCartDirectory(signal()),{code:"UNAUTHORIZED"});
  const count=f.ownerCalls.length;
  await assert.rejects(verifyCartDirectorySession(signal(),actorId,familyId),{code:"UNAUTHORIZED"});
  assert.equal(f.ownerCalls.length,count);
});
test("directory shared lifetime refuses expired initial evidence and late owner completion",async t=>{
  const session=principal(); let now=0, calls=0;
  t.mock.method(performance,"now",()=>now);
  const transport=createCartDirectoryTransport(() => true, (signal, actor, _family, _renew, now)=>readNativeCustomerAdmission(async()=>({enabled:true,session}),signal,actor,now),async()=>{
    calls++; now=12001; return {value:page,expiresAt:Date.parse(session.sessionExpiresAt)};
  });
  await assert.rejects(transport.readVerifiedCartDirectory(signal()));
  assert.equal(calls,1);
  const expired=createCartDirectoryTransport(() => true, (signal,actor,_family,_renew,now)=>readNativeCustomerAdmission(async()=>({enabled:true,session:{...session,sessionExpiresAt:new Date(Date.now()-1000).toISOString()}}),signal,actor,now),async()=>assert.fail("expired admission dispatched"));
  await assert.rejects(expired.readVerifiedCartDirectory(signal()),{code:"UNAUTHORIZED"});
});

test("native cart directory consumes only the selected origin and denies a missing endpoint", async () => {
  const session = principal();
  const binding = {
    readAdmission: async () => ({ enabled: true, session }),
    withRead: async () => assert.fail("unconfigured owner acquired credentials"),
  };
  const unavailable = createNativeCartDirectoryTransport({ ...binding, origin: null });
  assert.equal(unavailable.isCartDirectoryConfigured(), false);
  await assert.rejects(unavailable.readVerifiedCartDirectory(signal()), { code: "OWNER_UNAVAILABLE" });
  const selected = createNativeCartDirectoryTransport({ ...binding, origin: "http://127.0.0.1:3212" });
  assert.equal(selected.isCartDirectoryConfigured(), true);
});

test("native directory rejects browser-family receipts before session publication or credential acquisition", async () => {
  const session = { ...principal(), familyId };
  let acquired = 0;
  const transport = createNativeCartDirectoryTransport({
    origin: "http://127.0.0.1:3212",
    readAdmission: async () => ({ enabled: true, session }),
    withRead: async () => { acquired++; return { kind: "ready", value: page, expiresAt: Date.now() + 10000 }; },
  });
  await assert.rejects(transport.verifyCartDirectorySession(signal()), { code: "UNAUTHORIZED" });
  await assert.rejects(transport.readVerifiedCartDirectory(signal()), { code: "UNAUTHORIZED" });
  await assert.rejects(transport.verifyCartDirectorySession(signal(), actorId, familyId), { code: "UNAUTHORIZED" });
  assert.equal(acquired, 0);
});

test("native directory must not dispatch after its initiating Identity expiry", async t => {
  let wall = Date.now();
  const expiresAt = wall + 1000;
  t.mock.method(Date, "now", () => wall);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("expired directory dispatched"));
  const transport = createNativeCartDirectoryTransport({
    origin: "http://127.0.0.1:3212",
    readAdmission: async () => ({ enabled: true, session: { ...principal(), sessionExpiresAt: new Date(expiresAt).toISOString() } }),
    withRead: async (_signal, read) => {
      wall = expiresAt;
      return { kind: "ready", value: await read("synthetic"), expiresAt: expiresAt + 10000 };
    },
  });
  await assert.rejects(transport.readVerifiedCartDirectory(signal()), { code: "UNAUTHORIZED" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("native directory shares the access owner's refusal and does not acquire an unavailable destination", async () => {
  let acquired = 0;
  const malformed = { ...principal(), extra: true };
  const binding = {
    readAdmission: async () => { acquired++; return { enabled: true, session: malformed }; },
    withRead: async () => assert.fail("invalid directory reached credentials"),
  };
  const unavailable = createNativeCartDirectoryTransport({ ...binding, origin: null });
  await assert.rejects(unavailable.readVerifiedCartDirectory(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(acquired, 0);
  const configured = createNativeCartDirectoryTransport({ ...binding, origin: "http://127.0.0.1:3212" });
  await assert.rejects(configured.verifyCartDirectorySession(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(acquired, 1);
});

test("browser directory refuses an unconfigured DSH destination before acquiring Identity evidence", async t => {
  const key = "EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN";
  const original = process.env[key];
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => { if (location) Object.defineProperty(globalThis, "location", location); else Reflect.deleteProperty(globalThis, "location"); });
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("unconfigured directory acquired Identity evidence"));
  for (const origin of ["", "http://foreign.invalid:3212", "http://dsh.bthwani.localhost:3212/path"]) {
    process.env[key] = origin;
    assert.equal(isCartDirectoryConfigured(), false);
    await assert.rejects(readVerifiedCartDirectory(signal()), { code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("browser directory consumes explicitly selected owner endpoints without a configuration relay", async t => {
  const keys = ["EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN", "EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN"];
  const previous = keys.map(key => [key, process.env[key]]);
  t.after(() => { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env[keys[0]] = "http://identity.bthwani.localhost:4211";
  process.env[keys[1]] = "http://dsh.bthwani.localhost:4212";
  const f = fixture(t);
  assert.equal(isCartDirectoryConfigured(), true);
  assert.deepEqual((await readVerifiedCartDirectory(signal())).value, page);
  assert.deepEqual(f.ownerCalls, ["http://dsh.bthwani.localhost:4212/v1/carts"]);
});

test("directory refuses a delayed owner read and a late result on the admitted receipt clock",async t=>{
  const {createIdentityExpiryClock,parseVerifiedIdentitySession}=await import("@bthwani/identity");
  for(const phase of ["dispatch","settlement"])await t.test(phase,async t=>{
    const start=Date.now();let wall=start,elapsed=100,sent=0;
    t.mock.method(Date,"now",()=>wall);t.mock.method(performance,"now",()=>elapsed);
    const source=createIdentityExpiryClock();
    const proof=parseVerifiedIdentitySession({...principal(),sessionExpiresAt:new Date(start+15000).toISOString()},source);
    wall=start+10000;source();wall=start;
    const transport=createCartDirectoryTransport(()=>true,(signal,actor,_family,_renew,now)=>
      readNativeCustomerAdmission(async()=>({enabled:true,session:proof}),signal,actor,now),async(_before,_after,_signal,check)=>{
      if(phase==="dispatch")elapsed+=5001;
      check();sent++;
      if(phase==="settlement")elapsed+=5001;
      return {value:page,expiresAt:start+60000};
    });
    await assert.rejects(transport.readVerifiedCartDirectory(signal()),{code:"UNAUTHORIZED"});
    assert.equal(sent,phase==="dispatch"?0:1);
  });
});

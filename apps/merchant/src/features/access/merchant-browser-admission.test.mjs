import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserEmployees, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { createBrowserMerchantAgreement, resolveWltBrowserOrigin, WltReadError } from "@bthwani/wlt";
import { createBrowserMerchantPublicLink } from "../stores/merchant-public-link-proof.ts";
import { requireMerchantBrowserSession } from "./entry-access.ts";
import { readBrowserAdmission, readBrowserStanding } from "./merchant-browser-admission.ts";

test("Merchant direct employee SDK rejects foreign or absent session before dispatch", async t=>{
  t.mock.method(globalThis,"fetch",async()=>assert.fail("unadmitted dispatch"));
  const session={actorId:"merchant-a",role:"merchant",familyId:"11111111-1111-4111-a111-111111111111",sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  let accessorReads=0;
  for(const invalid of [undefined,{...session,familyId:undefined},{...session,familyId:session.familyId+"\n"},{...session,role:"customer"},{...session,actorId:"merchant-b"},Object.create(session),{...session,get familyId(){accessorReads++;return session.familyId;}},{...session,sessionExpiresAt:"2026-02-30T00:00:00Z"}]){
    assert.throws(()=>createBrowserEmployees("http://identity.bthwani.localhost:3211","http://dsh.bthwani.localhost:3212",requireMerchantBrowserSession("merchant-a",invalid),{kind:"merchant",storeId:"store-a"}),{status:401});
  }
  assert.equal(accessorReads,0);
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
  assert.deepEqual(await readBrowserStanding(actorId,signal(),admission.session),{value:stores,expiresAt:Date.parse(session.sessionExpiresAt)});
  const owner = createBrowserMerchantAgreement(identity,wlt,requireMerchantBrowserSession(actorId,admission.session,()=>new WltReadError(401)));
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
  assert.throws(()=>createBrowserMerchantAgreement(identity,wlt,requireMerchantBrowserSession(actorId,session,()=>new WltReadError(401))),{status:401});
});

test("public sharing uses the exact configured browser DSH for anonymous and owner proof", async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const browser = "http://dsh.bthwani.localhost:3212", identity = "http://identity.bthwani.localhost:3211";
  const actorId = "merchant-a", storeId = "store-a", familyId = "11111111-1111-4111-a111-111111111111";
  const session = { actorId, role: "merchant", familyId, sessionExpiresAt: new Date(Date.now()+60000).toISOString() };
  const target = { actorId, storeId, customerOrigin: "http://customer.bthwani.localhost:8081" };
  const grant = Buffer.alloc(68,7).toString("base64url");
  const signal = () => new AbortController().signal;
  const reply = value => Response.json(value,{headers:{"Cache-Control":"no-store"}});
  async function readBrowserMerchantPublicLink(scope, signal, receipt) {
    const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    const admitted=requireMerchantBrowserSession(scope.actorId,receipt);
    return (await createBrowserMerchantPublicLink(identity,dsh,admitted)(scope,signal,()=> {
      signal.throwIfAborted();
      requireMerchantBrowserSession(scope.actorId,receipt);
    })).value;
  }
  const calls = [];
  let withdrawn = false, foreign = false;
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw); calls.push(url);
    if (url === browser + "/v1/public/stores/store-a") {
      assert.equal(new Headers(init.headers).get("Authorization"), null);
      if (withdrawn) return Response.json({error:"NOT_FOUND"},{status:404});
      return reply({id:storeId,name:"Store",cityId:"sanaa",verticalId:"grocery",orderabilityStatus:"CLOSED_BY_SCHEDULE",orderingAvailable:false});
    }
    if (url === identity+"/v1/browser/sessions/current") return reply({ enabled:true, renewalRequired:false, session:{actorId,role:"merchant",sessionExpiresAt:session.sessionExpiresAt},familyId });
    if (url === identity+"/v1/browser/sessions/owner-grant") return reply({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    assert.equal(url, browser+"/v1/stores/store-a/profile");
    assert.equal(new Headers(init.headers).get("Authorization"),"Bearer "+grant);
    return reply({storeId,actorId:foreign?"other":actorId,name:"Store",description:"",version:1,published:true});
  });
  assert.equal(await readBrowserMerchantPublicLink(target,signal(),session),target.customerOrigin+"/storefront/store-a");
  assert.equal(calls[0],browser+"/v1/public/stores/store-a");
  assert.ok(calls.includes(browser+"/v1/stores/store-a/profile"));
  const initial=calls.length;
  const configKey = "EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN";
  const previousOrigin = process.env[configKey];
  try {
    process.env[configKey] = "http://127.0.0.1:3212";
    await assert.rejects(readBrowserMerchantPublicLink(target,signal(),session),{status:503});
    assert.equal(calls.length,initial);
  } finally {
    if (previousOrigin === undefined) delete process.env[configKey];
    else process.env[configKey] = previousOrigin;
  }
  await assert.rejects(readBrowserMerchantPublicLink(target,signal(),{...session,actorId:"other"}),{status:401});
  assert.equal(calls.length,initial);
  withdrawn=true;
  await assert.rejects(readBrowserMerchantPublicLink(target,signal(),session));
  assert.equal(calls.length,initial+1);
  withdrawn=false; foreign=true;
  await assert.rejects(readBrowserMerchantPublicLink(target,signal(),session));
});

test("Merchant feature consumers call the original SDK, not a combined application owner facade", async () => {
  const { readFile, access } = await import("node:fs/promises");
  await assert.rejects(access(new URL("./merchant-owner-web.ts", import.meta.url)), { code: "ENOENT" });
  const consumers = {"../employees/employee-transport.ts":"createBrowserEmployees","../stores/store-profile-transport.ts":"createBrowserMerchantStoreProfile","../stores/store-availability-transport.ts":"createBrowserStoreAvailability","../onboarding/store-registration-transport.ts":"createBrowserMerchantRegistration","../finance/commercial-agreement-transport.ts":"createBrowserMerchantAgreement"};
  const catalog = await readFile(new URL("../catalog/catalog-transport.ts",import.meta.url),"utf8");
  for (const factory of ["createBrowserMerchantCatalog","createBrowserMerchantCatalogImport"]) assert.match(catalog,new RegExp("executeMerchantDshOperation\\([^;]+, "+factory+","));
  assert.doesNotMatch(catalog,/merchant-owner-web|directMerchantCatalog/);
  for (const [file,sdk] of Object.entries(consumers)) {
    const source = await readFile(new URL(file,import.meta.url),"utf8");
    assert.match(source, new RegExp("\\b"+sdk+"\\b"),file);
    assert.doesNotMatch(source,/merchant-owner-web|directMerchant(?:Agreement|Catalog|StoreProfile|Availability|Registration|Employees)/,file);
    if (file.includes("/finance/")) assert.match(source,/requireMerchantBrowserSession\(/,file);
    else assert.match(source,/executeMerchantDshOperation\(/,file);
  }
});

test("merchant financial topology denial belongs to the canonical SDK before any network effect", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,"location");
  t.after(() => previous ? Object.defineProperty(globalThis,"location",previous) : Reflect.deleteProperty(globalThis,"location"));
  let requests=0;
  t.mock.method(globalThis,"fetch",async()=>{requests++;assert.fail("foreign owner dispatch");});
  const actorId="merchant-a", storeId="store-a";
  const session={actorId,role:"merchant",familyId:"11111111-1111-4111-a111-111111111111",sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  const command={version:1,proposalOperationId:"proposal-001",operationId:"decision-001",decision:"ACCEPTED",reason:"accepted"};
  const signal=()=>new AbortController().signal;
  const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const wlt=resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN);
  for(const origin of ["http://customer.bthwani.localhost:8081","http://captain.bthwani.localhost:8083","http://localhost:13000","http://merchant.bthwani.localhost:8082/path","http://merchant.bthwani.localhost:0","https://merchant.bthwani.localhost:8082","http://foreign.invalid:8082"]){
    Object.defineProperty(globalThis,"location",{configurable:true,value:{origin}});
    const owner=createBrowserMerchantAgreement(identity,wlt,requireMerchantBrowserSession(actorId,session,()=>new WltReadError(401)));
    await assert.rejects(owner.review(storeId,signal()),{status:503},origin);
    await assert.rejects(owner.decide(storeId,command,signal(),()=>true),{outcome:"NOT_SENT"},origin);
  }
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://merchant.bthwani.localhost:8082"}});
  for(const foreign of ["http://127.0.0.1:3213","http://dsh.bthwani.localhost:3212","http://wlt.bthwani.localhost:3213/path"]){
    const owner=createBrowserMerchantAgreement(identity,foreign,requireMerchantBrowserSession(actorId,session,()=>new WltReadError(401)));
    await assert.rejects(owner.review(storeId,signal()),{status:503},foreign);
    await assert.rejects(owner.decide(storeId,command,signal(),()=>true),{outcome:"NOT_SENT"},foreign);
  }
  assert.equal(requests,0,"no Identity grant or financial owner request may be dispatched");
  const {readFile}=await import("node:fs/promises");
  for(const file of ["../finance/commercial-agreement-transport.ts"]){
    const source=await readFile(new URL(file,import.meta.url),"utf8");
    assert.doesNotMatch(source,/surfaceAdmitted|globalThis\.location|merchant\.bthwani\.localhost/);
    assert.match(source,/createBrowserMerchantAgreement\(identity, wlt,/);
  }
});

test("Merchant consumes the owner receipt parser without a local family syntax", async () => {
  const {readFile}=await import("node:fs/promises");
  const source=await readFile(new URL("./entry-access.ts",import.meta.url),"utf8");
  assert.match(source,/admitted = parseBrowserIdentitySession\(session\)/);
  assert.match(source,/\? parseBrowserIdentitySession\(value, now\)/);
  assert.doesNotMatch(source,/\[a-f0-9\]/);
});

test("Merchant defaults and explicit empty/alternate browser origins retain the native environment contract", () => {
  const keys = ["EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN", "EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN", "EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN"];
  const original = keys.map(key => [key, process.env[key]]);
  try {
    for (const key of keys) delete process.env[key];
    assert.deepEqual([resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN), resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN), resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN)], ["http://identity.bthwani.localhost:3211","http://dsh.bthwani.localhost:3212","http://wlt.bthwani.localhost:3213"]);
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN = "";
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN = "http://dsh.bthwani.localhost:4212";
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN = "";
    assert.deepEqual([resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN), resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN), resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN)], ["", "http://dsh.bthwani.localhost:4212", ""]);
  } finally {
    for (const [key, value] of original) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("catalog and import select the same original transport boundary", async () => {
  const {readFile,access}=await import("node:fs/promises");
  const source=await readFile(new URL("../catalog/catalog-transport.ts",import.meta.url),"utf8");
  assert.doesNotMatch(source,/Platform\.OS/);
  assert.doesNotMatch(source,/withNativeMerchantSession\(/);
  assert.doesNotMatch(source,/requireMerchantBrowserSession\(/);
  assert.match(source,/export async function requestCatalogImport\(/);
  assert.match(source,/createBrowserMerchantCatalogImport/);
  await assert.rejects(access(new URL("../catalog/catalog-import-transport.ts",import.meta.url)),{code:"ENOENT"});
});

test("browser owner client cannot be constructed from an elapsed original Merchant receipt after clock rollback", async t => {
  const { merchantSessionRemaining } = await import("./entry-access.ts");
  const start = Date.parse("2026-12-06T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let mono = 0;
  t.mock.method(performance, "now", () => mono);
  const session = Object.freeze({ actorId: "merchant-a", role: "merchant", familyId: "11111111-1111-4111-a111-111111111111", sessionExpiresAt: new Date(start + 1000).toISOString() });
  assert.equal(merchantSessionRemaining(session), 1000);
  assert.deepEqual(requireMerchantBrowserSession("merchant-a", session), session);
  mono = 1001;
  t.mock.timers.setTime(start - 10000);
  assert.throws(() => requireMerchantBrowserSession("merchant-a", session), { status: 401 });
  assert.throws(() => requireMerchantBrowserSession("merchant-a", session, () => new WltReadError(401)), { status: 401 });
  const fresh = Object.freeze({ ...session, sessionExpiresAt: new Date(start + 120000).toISOString() });
  assert.deepEqual(requireMerchantBrowserSession("merchant-a", fresh), fresh);
});

test("private DSH features share the existing Merchant admission transport, not independent platform selectors", async () => {
  const {readFile}=await import("node:fs/promises");
  for (const file of ["../catalog/catalog-transport.ts","../employees/employee-transport.ts","../onboarding/store-registration-transport.ts","../stores/store-profile-transport.ts","../stores/store-availability-transport.ts"]) {
    const source=await readFile(new URL(file,import.meta.url),"utf8");
    assert.doesNotMatch(source,/Platform\.OS|withNativeMerchantSession\(|requireMerchantBrowserSession\(/,file);
    assert.match(source,/executeMerchantDshOperation\(/,file);
  }
  const owner=await readFile(new URL("./admission-transport.ts",import.meta.url),"utf8");
  assert.match(owner,/export async function executeMerchantDshOperation</);
});

test("public link proof cannot start private owner admission after the initiating receipt expires", async t => {
  const {merchantSessionRemaining}=await import("./entry-access.ts");
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://merchant.bthwani.localhost:8082"}});
  t.after(()=>previous ? Object.defineProperty(globalThis,"location",previous) : Reflect.deleteProperty(globalThis,"location"));
  const start=Date.parse("2026-12-06T12:00:00Z");
  let mono=0;
  t.mock.timers.enable({apis:["Date"],now:start});
  t.mock.method(performance,"now",()=>mono);
  const session=Object.freeze({actorId:"merchant-a",role:"merchant",familyId:"11111111-1111-4111-a111-111111111111",sessionExpiresAt:new Date(start+1000).toISOString()});
  assert.equal(merchantSessionRemaining(session),1000);
  const calls=[];
  t.mock.method(globalThis,"fetch",async raw=>{
    calls.push(String(raw));
    assert.equal(String(raw),"http://dsh.bthwani.localhost:3212/v1/public/stores/store-a");
    mono=1001;
    t.mock.timers.setTime(start-10000);
    return Response.json({id:"store-a",name:"Store",cityId:"sanaa",verticalId:"grocery",orderabilityStatus:"CLOSED_BY_SCHEDULE",orderingAvailable:false},{headers:{"Cache-Control":"no-store"}});
  });
  const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const owner=createBrowserMerchantPublicLink(identity,dsh,requireMerchantBrowserSession(session.actorId,session));
  await assert.rejects(owner({actorId:session.actorId,storeId:"store-a",customerOrigin:"http://customer.bthwani.localhost:8081"},new AbortController().signal,()=>{
    requireMerchantBrowserSession(session.actorId,session);
  }),{status:401});
  assert.equal(calls.length,1);
});

test("Merchant Store standing preserves the shorter final Identity lifetime", async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const actorId = "merchant-a", familyId = "11111111-1111-4111-a111-111111111111";
  const start = Date.now();
  const session = { actorId, role: "merchant", familyId, sessionExpiresAt: new Date(start + 60000).toISOString() };
  const shorter = new Date(start + 30000).toISOString();
  const value = { actorId, stores: [] };
  const grant = Buffer.alloc(68, 7).toString("base64url");
  let dispatched = false;
  const reply = data => Response.json(data, { headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async raw => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") return reply({ enabled: true, renewalRequired: false,
      session: { actorId, role: "merchant", sessionExpiresAt: dispatched ? shorter : session.sessionExpiresAt }, familyId });
    if (url === identity + "/v1/browser/sessions/owner-grant") return reply({ grant, expiresAt: new Date(start + 15000).toISOString() });
    assert.equal(url, dsh + "/v1/stores/mine");
    dispatched = true;
    return reply(value);
  });
  assert.deepEqual(await readBrowserStanding(actorId, new AbortController().signal, session), {
    value, expiresAt: Date.parse(shorter),
  });
  assert.equal(dispatched, true);
});

test("Merchant standing cannot re-anchor an elapsed initiating receipt after a wall-clock rollback", async t => {
  const { merchantSessionRemaining } = await import("./entry-access.ts");
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const start = Date.parse("2026-12-06T12:00:00Z");
  let mono = 0;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(performance, "now", () => mono);
  const actorId = "merchant-a", familyId = "11111111-1111-4111-a111-111111111111";
  const session = Object.freeze({ actorId, role: "merchant", familyId, sessionExpiresAt: new Date(start + 1000).toISOString() });
  assert.equal(merchantSessionRemaining(session), 1000);
  mono = 100;
  t.mock.timers.setTime(start - 10000);
  const grant = Buffer.alloc(68, 7).toString("base64url");
  let sent = false, finalObserved = false;
  const reply = data => Response.json(data, { headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async raw => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") {
      if (sent) finalObserved = true;
      return reply({ enabled: true, renewalRequired: false,
        session: { actorId, role: "merchant", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") return reply({ grant, expiresAt: session.sessionExpiresAt });
    assert.equal(url, dsh + "/v1/stores/mine");
    sent = true;
    mono = 1001;
    return reply({ actorId, stores: [] });
  });
  await assert.rejects(readBrowserStanding(actorId, new AbortController().signal, session), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(sent, true);
  assert.equal(finalObserved, false, "an expired initiating receipt must not dispatch another owner observation");
});

test("public link retains the exact private publication settlement lifetime", async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const actorId = "merchant-a", storeId = "store-a", familyId = "11111111-1111-4111-a111-111111111111";
  const start = Date.now();
  const session = { actorId, role: "merchant", familyId, sessionExpiresAt: new Date(start + 60000).toISOString() };
  const shorter = new Date(start + 30000).toISOString();
  const grant = Buffer.alloc(68, 7).toString("base64url");
  let dispatched = false;
  const reply = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async raw => {
    const url = String(raw);
    if (url === dsh + "/v1/public/stores/store-a") return reply({ id: storeId, name: "Store", cityId: "sanaa", verticalId: "grocery", orderabilityStatus: "CLOSED_BY_SCHEDULE", orderingAvailable: false });
    if (url === identity + "/v1/browser/sessions/current") return reply({ enabled: true, renewalRequired: false,
      session: { actorId, role: "merchant", sessionExpiresAt: dispatched ? shorter : session.sessionExpiresAt }, familyId });
    if (url === identity + "/v1/browser/sessions/owner-grant") return reply({ grant, expiresAt: new Date(start + 15000).toISOString() });
    assert.equal(url, dsh + "/v1/stores/store-a/profile");
    dispatched = true;
    return reply({ storeId, actorId, name: "Store", description: "", version: 1, published: true });
  });
  const target = { actorId, storeId, customerOrigin: "http://customer.bthwani.localhost:8081" };
  const owner = createBrowserMerchantPublicLink(identity, dsh, requireMerchantBrowserSession(actorId, session));
  assert.deepEqual(await owner(target, new AbortController().signal, () => {}), {
    value: target.customerOrigin + "/storefront/store-a", expiresAt: Date.parse(shorter),
  });
  assert.equal(dispatched, true);
});

test("Merchant reads browser settings directly at the original owner interfaces", async () => {
  const { readFile, access } = await import("node:fs/promises");
  for (const [file, owners] of [
    ["./admission-transport.ts", ["Identity", "Dsh"]],
    ["./merchant-browser-admission.ts", ["Identity", "Dsh"]],
    ["../finance/commercial-agreement-transport.ts", ["Identity", "Wlt"]],
  ]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    for (const owner of owners) {
      assert.ok(source.includes("resolve" + owner + "BrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_" + owner.toUpperCase() + "_ORIGIN)"));
    }
    assert.doesNotMatch(source, /browser-owner-configuration|merchantBrowserOrigins|surfaceAdmitted/);
  }
  await assert.rejects(access(new URL("./browser-owner-configuration.ts", import.meta.url)), { code: "ENOENT" });
});

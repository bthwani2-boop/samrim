import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { resolveWltBrowserOrigin } from "@bthwani/wlt";
import { createCaptainWalletReaders } from "./wallet-transport.web.ts";

const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
const wlt = resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN);
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const actorId = "captain-a";
const standing = {actorId, status:"APPROVED", version:3};
const coverage = {actorId, currency:"YER", postedPersonalFundingYer:"9007199254740993", activeCodHoldYer:"300", debitedCodYer:"200", availableCodCoverYer:"9007199254740493"};
const history = {actorId, currency:"YER", items:[], hasMore:false, nextCursor:null};
const grant = Buffer.alloc(68, 7).toString("base64url");
const json = value => Response.json(value,{headers:{"Cache-Control":"no-store"}});
const signal = () => new AbortController().signal;
const cursor = Buffer.from("2026-12-01T00:00:00Z|funding-0001").toString("base64url");

test("Captain wallet direct read and pagination bind standing, actor and family without native transport", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://captain.bthwani.localhost:8083"}});
  t.after(() => previous ? Object.defineProperty(globalThis,"location",previous) : Reflect.deleteProperty(globalThis,"location"));
  const session = {actorId,role:"captain",sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  let currentFamily=familyId, currentStanding=standing, mode="";
  const operations=[], routes=[];
  t.mock.method(globalThis,"fetch",async (raw,init)=>{
    const url = String(raw);
    if (url === identity+"/v1/browser/sessions/current") return json({enabled:true,renewalRequired:false,session,familyId:currentFamily});
    if (url === identity+"/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"],"captain:"+actorId+":"+familyId);
      return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(init.credentials,"omit");
    assert.equal(init.headers.Authorization,"Bearer "+grant);
    if (url === dsh+"/v1/captains/me/standing") return json(currentStanding);
    assert.ok(url === wlt+"/v1/captains/me/cod-coverage" || url.startsWith(wlt+"/v1/captains/me/personal-funding/transactions"));
    assert.equal(init.method,"GET");
    routes.push(url);
    if(mode==="standing") currentStanding={...standing,version:4};
    if(mode==="family") currentFamily=replacement;
    return json(url.includes("/transactions") ? history : coverage);
  });
  const readers=createCaptainWalletReaders(session,familyId);
  await assert.rejects(createCaptainWalletReaders(session,undefined).read(standing,signal()),{code:"CAPTAIN_CONTEXT_CHANGED"});
  assert.equal(routes.length,0);
  assert.deepEqual((await readers.read(standing,signal())).value,{actorId,coverage,history});
  assert.deepEqual((await readers.page(standing,cursor,signal())).value,history);
  assert.deepEqual(routes.sort(),[wlt+"/v1/captains/me/cod-coverage",wlt+"/v1/captains/me/personal-funding/transactions",wlt+"/v1/captains/me/personal-funding/transactions?cursor="+cursor].sort());
  assert.equal(operations.filter(op=>op==="getCurrentCaptainStanding").length,4);
  mode="standing";
  await assert.rejects(readers.read(standing,signal()),{code:"CAPTAIN_CONTEXT_CHANGED"});
  currentStanding=standing;
  mode="family";
  await assert.rejects(readers.page(standing,cursor,signal()),{code:"SESSION_CONTEXT_CHANGED"});
  const count=routes.length;
  await assert.rejects(readers.read(standing,signal()),{code:"SESSION_CONTEXT_CHANGED"});
  assert.equal(routes.length,count);
});

test("Captain browser continuation must be a canonical WLT cursor before Identity or standing admission",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://captain.bthwani.localhost:8083"}});
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  const fetch=t.mock.method(globalThis,"fetch",()=>json({enabled:true,session:null,familyId:null,renewalRequired:false}));
  const readers=createCaptainWalletReaders({actorId,role:"captain",sessionExpiresAt:new Date(Date.now()+60000).toISOString()},familyId);
  for(const invalid of ["a".repeat(24),cursor+"\n",Buffer.from("2026-02-30T00:00:00Z|funding-001").toString("base64url")])await assert.rejects(readers.page(standing,invalid,signal()),{status:400});
  assert.equal(fetch.mock.callCount(),0);
});

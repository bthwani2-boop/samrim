import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserOperatorPublicationReview, isPublicationReviewPage, listOperatorStorePublicationReview } from "./operator-publication-review.ts";

const origin = "http://127.0.0.1:33222";
const bearer = Buffer.alloc(32, 7).toString("base64url");
const item = { id: "store-01", name: "Test Store", verticalId: "grocery", cityActive: true,
  verticalActive: true, locationRecorded: true, registrationTermsRecorded: true,
  weeklyHoursRecorded: false, catalogRecorded: false };
const page = { cityId: "sanaa", relation: "DIRECT", items: [item] };
test("publication review refuses unknown fields, approval claims and cross-scope rows", () => {
  assert.equal(isPublicationReviewPage(page, "sanaa", "DIRECT"), true);
  for (const value of [
    { ...page, relation: "MARKETPLACE" },
    { ...page, cityId: "aden" },
    { ...page, items: [item, item] },
    { ...page, items: [{ ...item, published: true }] },
    { ...page, items: [{ ...item, registrationTermsRecorded: "true" }] },
    { ...page, items: [{ ...item, ownerActorId: "private" }] },
    { ...page, nextCursor: "store-01" },
  ]) assert.equal(isPublicationReviewPage(value, "sanaa", "DIRECT"), false);
  assert.equal(isPublicationReviewPage(page, "sanaa", "DIRECT", "sanaa.DIRECT.store-01"), false);
});
test("publication review reads only the current authorized DSH scope", async t => {
  const f = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.toString(), `${origin}/v1/operators/cities/sanaa/store-publication-review/DIRECT?after=sanaa.DIRECT.store-00`);
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Authorization, `Bearer ${bearer}`);
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await listOperatorStorePublicationReview(origin, "sanaa", "DIRECT", bearer, "sanaa.DIRECT.store-00"), page);
  await assert.rejects(listOperatorStorePublicationReview(origin, "sanaa", "DIRECT", bearer, "../other"), { status: 400 });
  assert.equal(f.mock.callCount(), 1);
});
test("publication review fails closed on revoked operator access", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "STORE_OPERATION_FORBIDDEN" }, { status: 403, headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(listOperatorStorePublicationReview(origin, "sanaa", "DIRECT", bearer), { status: 403 });
});

test("malformed publication scopes never dispatch or validate by coercion", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page, { headers: { "Cache-Control": "no-store" } }));
  for (const [city, relation, after] of [
    [["sanaa"], "DIRECT", undefined],
    ["sanaa", "DIRECT", ["store-00"]],
    ["sanaa", "DIRECT", "store-00\n"],
    ["sanaa", "DIRECT", "store-00"],
    ["sanaa", "DIRECT", "aden.DIRECT.store-00"],
    ["sanaa", "DIRECT", "sanaa.MARKETPLACE.store-00"],
    ["sanaa", "DIRECT", ""],
    ["sanaa", "UNKNOWN", undefined],
    ["", "DIRECT", undefined],
  ]) await assert.rejects(listOperatorStorePublicationReview(origin, city, relation, bearer, after), { status: 400 });
  await assert.rejects(listOperatorStorePublicationReview(origin, "sanaa", "DIRECT", [bearer]), { status: 401 });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(isPublicationReviewPage({ ...page, cityId: "" }, "", "DIRECT"), false);
  assert.equal(isPublicationReviewPage({ ...page, relation: "UNKNOWN" }, "sanaa", "UNKNOWN"), false);
  assert.equal(isPublicationReviewPage(page, "sanaa", "DIRECT", ["store-00"]), false);
});

test("projection accepts Go-valid names and refuses malformed Unicode or identifiers", () => {
  for (const name of ["\uFEFF", "متجر", "😀".repeat(120)]) {
    assert.equal(isPublicationReviewPage({ ...page, items: [{ ...item, name }] }, "sanaa", "DIRECT"), true);
  }
  for (const name of ["\u0085", "\u0085hidden", "name\u0000", "\ud800", "😀".repeat(121)]) {
    assert.equal(isPublicationReviewPage({ ...page, items: [{ ...item, name }] }, "sanaa", "DIRECT"), false);
  }
  for (const bad of [{ ...item, id: "store-01\n" }, { ...item, verticalId: "grocery\n" }]) {
    assert.equal(isPublicationReviewPage({ ...page, items: [bad] }, "sanaa", "DIRECT"), false);
  }
});

test("page cursors identify the actual final row of a strictly ordered bounded page", async t => {
  const items = Array.from({ length: 20 }, (_, n) => ({ ...item, id: "store-" + String(n + 1).padStart(2, "0") }));
  const full = { ...page, items, nextCursor: "sanaa.DIRECT.store-20" };
  assert.equal(isPublicationReviewPage(full, "sanaa", "DIRECT", "sanaa.DIRECT.store-00"), true);
  assert.equal(isPublicationReviewPage({ ...full, nextCursor: "sanaa.DIRECT.store-19" }, "sanaa", "DIRECT"), false);
  assert.equal(isPublicationReviewPage({ ...full, nextCursor: "aden.DIRECT.store-20" }, "sanaa", "DIRECT"), false);
  assert.equal(isPublicationReviewPage({ ...full, items: [...items, item] }, "sanaa", "DIRECT"), false);
  assert.equal(isPublicationReviewPage({ ...page, items: [] }, "sanaa", "DIRECT"), true);
  assert.equal(isPublicationReviewPage(null, "sanaa", "DIRECT"), false);
  assert.equal(isPublicationReviewPage({ ...page, items: [null] }, "sanaa", "DIRECT"), false);
  assert.equal(isPublicationReviewPage({ ...page, items: [Object.fromEntries(Object.entries(item).filter(([key]) => key !== "catalogRecorded"))] }, "sanaa", "DIRECT"), false);
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...full, nextCursor: "sanaa.DIRECT.store-19" }, { headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(listOperatorStorePublicationReview(origin, "sanaa", "DIRECT", bearer), { code: "OWNER_RESPONSE_INVALID" });
});

test("publication review rejects a noncanonical Identity credential before dispatch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page, { headers: { "Cache-Control": "no-store" } }));
  const invalid = bearer.slice(0, -1) + "B";
  await assert.rejects(listOperatorStorePublicationReview(origin, "sanaa", "DIRECT", invalid), { status: 401, code: "UNAUTHENTICATED" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("direct publication evidence binds operator family, exact operation and scoped cursor", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const grant = Buffer.alloc(68, 8).toString("base64url");
  const session = { actorId: "operator-review", role: "operator", sessionExpiresAt: new Date(Date.now()+60000).toISOString() };
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://localhost:13000"}});
  t.after(()=>prior?Object.defineProperty(globalThis,"location",prior):Reflect.deleteProperty(globalThis,"location"));
  const json = (value,status=200)=>Response.json(value,{status,headers:{"Cache-Control":"no-store"}});
  let mode="ready", calls=0;
  t.mock.method(globalThis,"fetch",async (input,init)=>{
    const url=String(input);
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],"listOperatorStorePublicationReview");
      assert.equal(init.headers["X-Session-Context"],"operator:"+session.actorId+":"+familyId);
      return mode==="denied"?json({error:"FORBIDDEN"},403):json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    if(url===identity+"/v1/browser/sessions/current") return json({enabled:true,renewalRequired:false,session,familyId:mode==="replaced"&&calls>0?"12345678-1234-4234-8234-123456789abd":familyId});
    assert.equal(url,dsh+"/v1/operators/cities/sanaa/store-publication-review/DIRECT?after=sanaa.DIRECT.store-00");
    assert.equal(init.method,"GET");
    assert.equal(init.credentials,"omit");
    assert.equal(init.headers.Authorization,"Bearer "+grant);
    calls++;
    return json(mode==="foreign"?{...page,cityId:"aden"}:page);
  });
  const read=createBrowserOperatorPublicationReview(identity,dsh,{...session,familyId});
  const invoke=()=>read(AbortSignal.timeout(5000),"sanaa","DIRECT","sanaa.DIRECT.store-00");
  assert.deepEqual((await invoke()).value,page);
  assert.throws(()=>read(AbortSignal.timeout(5000),"sanaa","DIRECT","aden.DIRECT.store-00"),{code:"INVALID_REQUEST"});
  mode="denied";
  await assert.rejects(invoke(),{status:403});
  assert.equal(calls,1);
  mode="foreign";
  await assert.rejects(invoke(),{code:"OWNER_RESPONSE_INVALID"});
  mode="replaced";
  await assert.rejects(invoke(),{code:"SESSION_CONTEXT_CHANGED"});
  assert.equal(calls,2);
  assert.throws(()=>createBrowserOperatorPublicationReview(identity,dsh,{...session,role:"merchant",familyId}),{status:401});
});

test("publication evidence refuses executable, inherited or hidden fields without reading them", () => {
  let accessed = 0;
  const accessor = (value, key) => Object.defineProperty({...value}, key, {
    enumerable:true, get(){ accessed++; return value[key]; },
  });
  const rows = [item];
  const invalid = [
    accessor(page,"items"),
    {...page,items:[accessor(item,"id")]},
    {...page,items:[accessor(item,"catalogRecorded")]},
    {...page,items:Object.defineProperty([...rows],"0",{enumerable:true,get(){accessed++;return item;}})},
    {...page,items:Object.assign([...rows],{[Symbol.iterator](){accessed++;return rows.values();}})},
    Object.assign(Object.create({cityId:"sanaa"}),{relation:"DIRECT",items:rows}),
    Object.defineProperty({...page},"hidden",{value:true}),
    {...page,items:[Object.defineProperty({...item},"hidden",{value:true})]},
    {...page,items:[{...item,[Symbol("hidden")]:true}]},
    {...page,items:new Array(1)},
    {...page,items:Object.assign([...rows],{extra:true})},
    {...page,nextCursor:undefined},
  ];
  for (const [index, candidate] of invalid.entries()) {
    assert.equal(isPublicationReviewPage(candidate,"sanaa","DIRECT"),false,"invalid projection "+index);
  }
  assert.equal(accessed,0);
  assert.equal(isPublicationReviewPage(page,"sanaa","DIRECT"),true);
});

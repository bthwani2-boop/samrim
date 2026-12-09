import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { readBrowserMerchantDSHStanding, readMerchantDSHStanding, standingFrom } from "./merchant-standing.ts";

const bearer = Buffer.alloc(32, 17).toString("base64url");
const actorId = "merchant-synthetic";
const store = { id: "store-a", name: "متجر", relation: "MARKETPLACE", published: false };
const direct = { id: "store-b", name: "مباشر", relation: "DIRECT", published: true };
const standing = { actorId, stores: [store, direct] };

test("Merchant standing preserves the exact bounded Store ownership projection", () => {
  const maximum = { actorId, stores: Array.from({ length: 100 }, (_, i) => ({
    ...store, id: `store-${i}`, name: "م".repeat(120),
  })) };
  for (const value of [{ actorId, stores: [] }, standing, maximum]) {
    assert.deepEqual(standingFrom(value), value);
  }
});

test("Store name projection matches the owner contract without normalizing stored names", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parse } = await import("yaml");
  const document = parse(await readFile(new URL("../contracts/openapi/dsh.openapi.yaml", import.meta.url), "utf8"));
  const schema = document.components.schemas.MerchantOwnedStore.properties.name;
  const pattern = new RegExp(schema.pattern, "u");
  for (const name of ["Shop", " Shop ", "\u3000Shop\u3000", "\ufeff", "\u0639".repeat(120), "\u{1f600}".repeat(120)]) {
    assert.ok(pattern.test(name));
    assert.ok(Array.from(name).length <= schema.maxLength);
    assert.equal(standingFrom({ actorId, stores: [{ ...store, name }] }).stores[0].name, name);
  }
  for (const name of ["", " ", "\u3000", "a\u0000b", "a\u0085b", "a\u007fb", "x".repeat(121)]) {
    assert.ok(!pattern.test(name) || Array.from(name).length > schema.maxLength);
    assert.throws(() => standingFrom({ actorId, stores: [{ ...store, name }] }), { code: "OWNER_RESPONSE_INVALID" });
  }
});

test("Merchant standing rejects malformed or ambiguous Store ownership projections", () => {
  const invalid = [
    null, [], 1, {}, { stores: [] }, { actorId },
    { ...standing, grant: true }, { ...standing, actorId: null },
    { ...standing, actorId: "" }, { ...standing, actorId: " merchant" },
    { ...standing, actorId: "a".repeat(129) }, { ...standing, stores: null },
    { ...standing, stores: Array.from({ length: 101 }, (_, i) => ({ ...store, id: `s-${i}` })) },
    { ...standing, stores: [store, { ...direct, id: store.id }] },
    ...[null, [], 1, {}, { ...store, owner: actorId }, { ...store, id: 1 },
      { ...store, id: "../other" }, { ...store, name: null }, { ...store, name: " " },
      { ...store, name: "م".repeat(121) }, { ...store, relation: "UNKNOWN" },
      { ...store, published: "false" },
      { id: store.id, name: store.name, relation: store.relation },
    ].map(value => ({ actorId, stores: [value] })),
  ];
  for (const value of invalid) {
    assert.throws(() => standingFrom(value), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
});

test("Merchant SDK reads the exact owner route, rejects denial and invalid success, and recovers", async () => {
  const calls = [];
  let reply = { status: 200, body: standing };
  const server = createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.writeHead(reply.status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const read = () => readMerchantDSHStanding(origin, bearer, AbortSignal.timeout(2000));
  try {
    await assert.rejects(readMerchantDSHStanding(origin, "invalid", AbortSignal.timeout(2000)),
      { status: 401, code: "UNAUTHENTICATED" });
    assert.equal(calls.length, 0);
    assert.deepEqual(await read(), standing);
    for (const [status, body, expected, code] of [
      [401, { code: "UNAUTHENTICATED" }, 401, "STORE_ACCESS_DENIED"],
      [403, { code: "STORE_OPERATION_FORBIDDEN" }, 403, "STORE_ACCESS_DENIED"],
      [401, standing, 502, "OWNER_RESPONSE_INVALID"],
      [403, { code: "STORE_ACCESS_DENIED" }, 502, "OWNER_RESPONSE_INVALID"],
      [403, { code: "STORE_OPERATION_FORBIDDEN", actorId }, 502, "OWNER_RESPONSE_INVALID"],
      [503, { code: "IDENTITY_OWNER_UNAVAILABLE" }, 503, "OWNER_UNAVAILABLE"],
      [503, standing, 503, "OWNER_UNAVAILABLE"],
      [201, standing, 502, "OWNER_RESPONSE_INVALID"],
    ]) {
      reply = { status, body };
      await assert.rejects(read(), { status: expected, code });
    }
    reply = { status: 200, body: { actorId, stores: [store, store] } };
    await assert.rejects(read(), { status: 502, code: "OWNER_RESPONSE_INVALID" });
    reply = { status: 200, body: { actorId, stores: [] } };
    assert.deepEqual(await read(), reply.body);
    assert.equal(calls.length, 11);
    for (const call of calls) {
      assert.deepEqual(call, { method: "GET", url: "/v1/stores/mine", authorization: `Bearer ${bearer}` });
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("Merchant standing admits only the canonical UTF-8 actor representation", () => {
  for (const id of ["actor", "م".repeat(64), "\uFEFFactor", "a\uFFFDb"]) {
    assert.deepEqual(standingFrom({ actorId: id, stores: [] }), { actorId: id, stores: [] });
  }
  for (const id of ["م".repeat(65), "a\u0000b", "a\u0085b", "\u0085actor", "\uD800", "actor\u00a0"]) {
    assert.throws(() => standingFrom({ actorId: id, stores: [] }), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
});

test("Merchant standing requires exact own fields and a dense Store projection", () => {
  const inheritedActor = Object.assign(Object.create({ actorId }), { stores: [] });
  const inheritedStore = Object.assign(Object.create({ id: store.id }), {
    name: store.name, relation: store.relation, published: store.published,
  });
  for (const value of [inheritedActor, { actorId, stores: [inheritedStore] }, { actorId, stores: Array(1) }]) {
    assert.throws(() => standingFrom(value), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
});

test("Merchant standing admits data snapshots without invoking accessors or custom iterators", () => {
  let calls = 0;
  const accessor = { ...store, get id() { calls++; return store.id; } };
  const iterator = [store];
  Object.defineProperty(iterator, Symbol.iterator, { value: function* () { calls++; yield store; } });
  for (const value of [
    { ...standing, stores: [accessor] },
    { ...standing, stores: iterator },
    Object.defineProperty({ ...standing }, "hidden", { value: true }),
    { ...standing, [Symbol("hidden")]: true },
    { ...standing, stores: [Object.defineProperty({ ...store }, "hidden", { value: true })] },
    { ...standing, stores: Object.assign([store], { extra: true }) },
  ]) assert.throws(() => standingFrom(value), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  assert.equal(calls, 0);
  const clean = standingFrom(standing);
  assert.deepEqual(clean, standing);
  assert.notEqual(clean.stores[0], standing.stores[0]);
});

test("browser Merchant directory binds its exact owner grant and refuses foreign family results", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const first = "11111111-1111-4111-a111-111111111111";
  const second = "22222222-2222-4222-a222-222222222222";
  const grant = Buffer.alloc(68,7).toString("base64url");
  const prior = Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://merchant.bthwani.localhost:8082"}});
  t.after(()=>prior?Object.defineProperty(globalThis,"location",prior):Reflect.deleteProperty(globalThis,"location"));
  const session = {actorId,role:"merchant",sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  let familyId=first, response=standing, swap=false, renewal=false, renewalOnReply=false, denied=false;
  const requests=[];
  const reply = value => Response.json(value,{headers:{"Cache-Control":"no-store"}});
  t.mock.method(globalThis,"fetch",async(raw,init)=>{
    const url=String(raw);
    if(url===identity+"/v1/browser/sessions/current") return reply({enabled:true,renewalRequired:renewal,session,familyId});
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],"listCurrentMerchantStores");
      assert.equal(init.headers["X-Session-Context"],"merchant:"+actorId+":"+first);
      return reply({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(url,dsh+"/v1/stores/mine");
    assert.equal(init.method,"GET");
    assert.equal(init.credentials,"omit");
    assert.equal(init.headers.Authorization,"Bearer "+grant);
    requests.push(url);
    if(swap) familyId=second;
    if(renewalOnReply) renewal=true;
    return denied ? Response.json({code:"STORE_OPERATION_FORBIDDEN"},{status:403,headers:{"Cache-Control":"no-store"}}) : reply(response);
  });
  const signal=()=>new AbortController().signal;
  const read=()=>readBrowserMerchantDSHStanding(identity,dsh,{...session,familyId:first},signal());
  assert.deepEqual((await read()).value,standing);
  response={...standing,actorId:"foreign"};
  await assert.rejects(read(),{code:"OWNER_RESPONSE_INVALID"});
  response=standing;
  renewalOnReply=true;
  await assert.rejects(read(),{code:"UNAUTHORIZED"});
  renewal=false;
  denied=true;
  await assert.rejects(read(),{code:"UNAUTHORIZED"});
  renewal=false;
  denied=false;
  renewalOnReply=false;
  assert.deepEqual((await read()).value,standing);
  swap=true;
  await assert.rejects(read(),{code:"SESSION_CONTEXT_CHANGED"});
  await assert.rejects(read(),{code:"SESSION_CONTEXT_CHANGED"});
  assert.equal(requests.length,6);
});

test("admitted standing preserves immutable actor, Store membership and every row", () => {
  const raw = structuredClone(standing);
  const projection = standingFrom(raw);
  assert.equal(Reflect.set(projection, "actorId", "another-merchant"), false);
  assert.equal(Reflect.set(projection.stores, 0, { ...store, id: "foreign-store" }), false);
  assert.equal(Reflect.set(projection.stores[0], "published", true), false);
  assert.equal(Reflect.set(projection.stores[1], "relation", "MARKETPLACE"), false);
  assert.equal(Reflect.set(standingFrom({ actorId, stores: [] }).stores, 0, store), false);
  raw.stores[0].published = true;
  raw.stores.push({ ...store, id: "other" });
  assert.deepEqual(projection, standing);
});

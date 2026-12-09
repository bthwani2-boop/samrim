import assert from "node:assert/strict";
import { test } from "node:test";
import * as dsh from "./index.ts";

const actor="customer-a", bearer=Buffer.alloc(32,13).toString("base64url"), origin="http://127.0.0.1:3202";
const first={storeId:"store-a",storeName:"Test Store",version:1,lineCount:2};
const page={actorId:actor,carts:[first]};
test("cart directory reads only the owner path and validates scope and cursor",async t=>{
  assert.equal(typeof dsh.listCurrentCustomerCarts,"function");
  const calls=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    calls.push([String(url),init.method,init.headers.Authorization]);
    return Response.json(page,{headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await dsh.listCurrentCustomerCarts(origin,bearer,actor),page);
  assert.deepEqual(calls,[[origin+"/v1/carts","GET","Bearer "+bearer]]);
  for(const bad of [{...page,actorId:"customer-b"},{...page,carts:[first,first]},{...page,carts:[{...first,lineCount:0}]},{...page,nextCursor:"store-a"},{...page,carts:[{...first,version:0}]},{...page,carts:[{...first,storeName:123}]}]){
    assert.throws(()=>dsh.parseCustomerCartDirectory(bad,actor));
  }
  assert.throws(()=>dsh.parseCustomerCartDirectory(page,actor,"store-a"));
  await assert.rejects(dsh.listCurrentCustomerCarts(origin,bearer,actor,"../store-a"));
  assert.equal(calls.length,1);
});
test("directory requires admitted actor and cursor and detaches owner rows", () => {
  for (const invalidActor of ["", " customer-a", "customer\u0000a", "x".repeat(129)]) {
    assert.throws(() => dsh.parseCustomerCartDirectory({ ...page, actorId: invalidActor }, invalidActor), {status: 502});
  }
  assert.throws(() => dsh.parseCustomerCartDirectory(page, actor, "../store"), {status: 502});
  const raw = { actorId: actor, carts: [{ ...first }] };
  const accepted = dsh.parseCustomerCartDirectory(raw, actor);
  raw.carts[0].storeName = "Changed";
  raw.carts.push({ ...first, storeId: "store-b" });
  assert.deepEqual(accepted, page);
  const inherited = Object.assign(Object.create({ nextCursor: undefined }), page);
  assert.throws(() => dsh.parseCustomerCartDirectory(inherited, actor), {status: 502});
});

test("browser directory confines the grant to DSH and drops replies after a family change", async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  try {
    const identity = "http://identity.bthwani.localhost:3211";
    const owner = "http://dsh.bthwani.localhost:3212";
    const grant = Buffer.alloc(68, 11).toString("base64url");
    const familyId = "12345678-1234-4234-8234-123456789abc";
    const session = { actorId: actor, role: "customer", sessionExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const state = { enabled: true, session, renewalRequired: false, familyId };
    const signal = new AbortController().signal;
    const calls = [];
    let replaced = false;
    const reply = body => Response.json(body, { headers: { "Cache-Control": "no-store" } });
    t.mock.method(globalThis, "fetch", async (url, init) => {
      calls.push(String(url));
      if (url === identity + "/v1/browser/sessions/current") {
        assert.equal(init.credentials, "include");
        return reply(replaced && calls.length === 4 ? { ...state, familyId: "12345678-1234-4234-8234-123456789abd" } : state);
      }
      if (url === identity + "/v1/browser/sessions/owner-grant") {
        assert.equal(init.headers["X-Session-Context"], "customer:" + actor + ":" + familyId);
        return reply({ grant, expiresAt: new Date(Date.now() + 15_000).toISOString() });
      }
      assert.equal(url, owner + "/v1/carts");
      assert.equal(init.headers.Authorization, "Bearer " + grant);
      assert.equal(init.credentials, "omit");
      return reply(page);
    });
    const result = await dsh.createBrowserCustomerCommerce(identity, owner, { ...session, familyId }).listCarts(signal);
    assert.deepEqual(result, { value: page, expiresAt: Date.parse(session.sessionExpiresAt) });
    assert.ok(Object.isFrozen(result.value));
    assert.ok(Object.isFrozen(result.value.carts));
    assert.ok(result.value.carts.every(Object.isFrozen));
    assert.equal(calls.length, 4);
    calls.length = 0;
    replaced = true;
    await assert.rejects(dsh.createBrowserCustomerCommerce(identity, owner, { ...session, familyId }).listCarts(signal), { status: 409 });
    assert.equal(calls.length, 4);
  } finally {
    if (prior) Object.defineProperty(globalThis, "location", prior);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("directory rejects invalid runtime selectors before dispatch", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(page, {headers: {"Cache-Control":"no-store"}}));
  await assert.rejects(dsh.listCurrentCustomerCarts(origin, bearer, "customer\u0000a"), {status: 401});
  await assert.rejects(dsh.listCurrentCustomerCarts(origin, bearer, actor, null), {status: 400});
  assert.equal(mock.mock.callCount(), 0);
});

test("directory enforces page shape, exact continuation and public IDs", () => {
  const carts = Array.from({length: 20}, (_, index) => ({ ...first, storeId: "store-" + String(index + 1).padStart(2, "0") }));
  const full = {actorId: actor, carts, nextCursor: "store-20"};
  assert.deepEqual(dsh.parseCustomerCartDirectory(full, actor), full);
  assert.deepEqual(dsh.parseCustomerCartDirectory({actorId:actor,carts:[]}, actor, "store-20"), {actorId:actor,carts:[]});
  for (const bad of [null, [], 1, {...page, nextCursor:undefined}, {...full,nextCursor:"store-19"}, {...full,carts:[...carts,first]},
    {...page,carts:[null]}, {...page,carts:[{...first,storeId:"BAD"}]}, {...page,carts:[{...first,storeName:"x".repeat(121)}]},
    {...page,carts:[{...first,storeName:"\ud800"}]}, {...page,carts:[{...first,lineCount:21}]}, {...page,carts:[{...first,version:Number.MAX_SAFE_INTEGER+1}]}]) {
    assert.throws(() => dsh.parseCustomerCartDirectory(bad, actor), {status:502});
  }
});

test("directory admits only loopback owner and verified continuation", async t => {
  const calls = [];
  const next = {actorId:actor,carts:[{...first,storeId:"store-b"}]};
  t.mock.method(globalThis,"fetch",async url => {
    calls.push(String(url));
    return Response.json(next,{headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await dsh.listCurrentCustomerCarts(origin,bearer,actor,"store-a"),next);
  assert.deepEqual(calls,[`${origin}/v1/carts?after=store-a`]);
  for (const invalidOrigin of ["https://example.test", "http://127.0.0.1:65536", null]) {
    await assert.rejects(dsh.listCurrentCustomerCarts(invalidOrigin,bearer,actor),{status:503});
  }
  await assert.rejects(dsh.listCurrentCustomerCarts(origin,null,actor),{status:401});
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(dsh.listCurrentCustomerCarts(origin,bearer,actor,undefined,abort.signal),{status:0});
  assert.equal(calls.length,1);
});

test("directory admits one exact data snapshot without executing accessors or iterators", () => {
  let calls = 0;
  const fail = () => { calls++; throw new Error("unexpected execution"); };
  const malformed = [
    Object.assign({}, page, { [Symbol("hidden")]: true }),
    Object.defineProperty({...page}, "hidden", {value: true}),
    {...page, carts: [Object.defineProperty({...first}, "storeName", {get:fail, enumerable:true})]},
    {...page, carts: Object.assign([first], {[Symbol.iterator]:fail})},
    {...page, carts: Object.assign([first], {extra:true})},
    {...page, carts: Array(1)},
    Object.assign(Object.create({nextCursor:undefined}), page),
  ];
  for (const value of malformed) {
    assert.throws(() => dsh.parseCustomerCartDirectory(value, actor), {code:"OWNER_RESPONSE_INVALID"});
  }
  assert.deepEqual(dsh.parseCustomerCartDirectory(new Proxy(page,{get:fail}),actor),page);
  assert.equal(calls,0);
});

test("full directory representation admits escaped contracted identifiers and names", async t => {
  const carts = Array.from({ length: 20 }, (_, i) => ({
    ...first, storeId: "a".repeat(62) + String(i).padStart(2, "0"),
    storeName: "\u{1f600}".repeat(120), version: Number.MAX_SAFE_INTEGER, lineCount: 20,
  }));
  const full = { actorId: actor, carts, nextCursor: carts.at(-1).storeId };
  const raw = JSON.stringify(full).replaceAll("\u{1f600}", "\\ud83d\\ude00")
    .replaceAll(/"a{62}\d{2}"/g, text => text.replaceAll("a", "\\u0061"));
  assert.ok(Buffer.byteLength(raw) > 32768);
  let body = raw;
  t.mock.method(globalThis, "fetch", async () => new Response(body, {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }));
  assert.deepEqual(await dsh.listCurrentCustomerCarts(origin, bearer, actor), full);
  body = raw.padEnd(65536, " ");
  assert.deepEqual(await dsh.listCurrentCustomerCarts(origin, bearer, actor), full);
  body += " ";
  await assert.rejects(dsh.listCurrentCustomerCarts(origin, bearer, actor), { code: "OWNER_RESPONSE_INVALID" });
  body = JSON.stringify({ ...full, carts: [...carts, { ...carts.at(-1), storeId: "z" }] });
  await assert.rejects(dsh.listCurrentCustomerCarts(origin, bearer, actor), { code: "OWNER_RESPONSE_INVALID" });
});

test("directory publishes immutable detached evidence for every admitted page shape", async t => {
  const carts = Array.from({ length: 20 }, (_, index) => ({ ...first, storeId: "store-" + String(index + 1).padStart(2, "0") }));
  const cases = [
    { raw: { actorId: actor, carts: [] }, after: undefined },
    { raw: { actorId: actor, carts: [{ ...first }] }, after: undefined },
    { raw: { actorId: actor, carts, nextCursor: "store-20" }, after: undefined },
    { raw: { actorId: actor, carts: [{ ...first, storeId: "store-21" }] }, after: "store-20" },
  ];
  let response;
  t.mock.method(globalThis, "fetch", async () => Response.json(response, { headers: { "Cache-Control": "no-store" } }));
  for (const { raw, after } of cases) {
    response = raw;
    for (const accepted of [dsh.parseCustomerCartDirectory(raw, actor, after), await dsh.listCurrentCustomerCarts(origin, bearer, actor, after)]) {
      assert.deepEqual(accepted, raw);
      assert.ok(Object.isFrozen(accepted));
      assert.ok(Object.isFrozen(accepted.carts));
      assert.equal(Reflect.set(accepted, "actorId", "customer-b"), false);
      assert.equal(Reflect.set(accepted, "nextCursor", "foreign-store"), false);
      assert.equal(Reflect.set(accepted.carts, "length", 0), false);
      for (const [index, entry] of accepted.carts.entries()) {
        assert.ok(Object.isFrozen(entry));
        assert.equal(Reflect.set(entry, "storeId", "foreign-store"), false);
        assert.equal(Reflect.set(entry, "storeName", "Changed"), false);
        assert.equal(Reflect.set(entry, "version", 99), false);
        assert.equal(Reflect.set(entry, "lineCount", 99), false);
        assert.equal(Reflect.deleteProperty(accepted.carts, String(index)), false);
      }
      assert.deepEqual(accepted, raw);
    }
  }
});

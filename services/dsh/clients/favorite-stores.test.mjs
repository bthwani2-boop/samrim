import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createBrowserCustomerCommerce, getCustomerFavoriteStore, listCustomerFavoriteStores,
  parseFavoriteStorePage, parseFavoriteStoreState, setCustomerFavoriteStore,
} from "./index.ts";

const actor = "customer-a";
const bearer = Buffer.alloc(32, 13).toString("base64url");
const origin = "http://127.0.0.1:3202";
const collection = "/v1/customers/me/favorite-stores";
const state = { actorId: actor, storeId: "store-a", favorite: true };
const page = { actorId: actor, storeIds: ["store-a", "store-b"] };
const reply = (value, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "no-store" },
});

test("favorite SDK uses owner operation paths and rejects foreign or malformed replies", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([String(url), init.method, init.body]);
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    return reply(String(url).endsWith("favorite-stores") ? page : state);
  });
  assert.deepEqual(await listCustomerFavoriteStores(origin, bearer, actor), page);
  assert.deepEqual(await getCustomerFavoriteStore(origin, bearer, actor, "store-a"), state);
  assert.deepEqual(await setCustomerFavoriteStore(origin, bearer, actor, "store-a", true), state);
  assert.deepEqual(calls, [
    [origin + collection, "GET", undefined],
    [origin + collection + "/store-a", "GET", undefined],
    [origin + collection + "/store-a", "PUT", JSON.stringify({ favorite: true })],
  ]);
  assert.throws(() => parseFavoriteStoreState({ ...state, actorId: "customer-b" }, actor, "store-a"));
  assert.throws(() => parseFavoriteStoreState({ ...state, favorite: false }, actor, "store-a", true));
  assert.throws(() => parseFavoriteStorePage({ ...page, storeIds: ["store-a", "store-a"] }, actor));
  assert.throws(() => parseFavoriteStorePage({ ...page, nextCursor: "store-b" }, actor));
  await assert.rejects(getCustomerFavoriteStore(origin, bearer, actor, "../store-a"));
  assert.equal(calls.length, 3);
});

test("favorite SDK preserves definitive refusal and never retries an uncertain write", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls.push(init.method);
    return calls.length === 1
      ? reply({ error: "STORE_UNAVAILABLE" }, 404)
      : reply({ error: "OWNER_UNAVAILABLE" }, 503);
  });
  await assert.rejects(setCustomerFavoriteStore(origin, bearer, actor, "store-a", true),
    { status: 404, code: "STORE_UNAVAILABLE" });
  await assert.rejects(setCustomerFavoriteStore(origin, bearer, actor, "store-a", true),
    { status: 503, code: "OPERATION_RESULT_UNKNOWN" });
  assert.deepEqual(calls, ["PUT", "PUT"]);
});

test("favorite pages admit only ordered bounded actor-scoped keysets", () => {
  const ids = Array.from({ length: 20 }, (_, index) => "store-" + String(index + 1).padStart(2, "0"));
  const full = { actorId: actor, storeIds: ids, nextCursor: ids.at(-1) };
  assert.deepEqual(parseFavoriteStorePage(full, actor), full);
  assert.deepEqual(parseFavoriteStorePage({ actorId: actor, storeIds: [] }, actor, ids.at(-1)), { actorId: actor, storeIds: [] });
  for (const bad of [
    null, { ...full, actorId: "customer-b" }, { ...full, extra: true },
    { ...full, nextCursor: ids[0] }, { ...full, storeIds: [...ids, "store-21"] },
    { ...full, storeIds: [...ids].reverse() }, { ...full, storeIds: [null] },
    { actorId: actor, storeIds: ["../private"] },
  ]) assert.throws(() => parseFavoriteStorePage(bad, actor), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => parseFavoriteStorePage(full, actor, ids[0]), { status: 502 });
  for (const bad of [null, { ...state, storeId: "store-b" }, { ...state, favorite: 1 }, { ...state, extra: true }])
    assert.throws(() => parseFavoriteStoreState(bad, actor, "store-a"), { status: 502 });
});

test("favorite continuation and removal preserve exact desired state and reject invalid input locally", async t => {
  const calls = [];
  const removal = { ...state, favorite: false };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([String(url), init.method, init.body]);
    return reply(init.method === "GET" ? { actorId: actor, storeIds: ["store-c"] } : removal);
  });
  assert.deepEqual(await listCustomerFavoriteStores(origin, bearer, actor, "store-b"), { actorId: actor, storeIds: ["store-c"] });
  assert.deepEqual(await setCustomerFavoriteStore(origin, bearer, actor, "store-a", false), removal);
  for (const invoke of [
    () => listCustomerFavoriteStores(origin, "bad", actor),
    () => listCustomerFavoriteStores(origin, bearer, actor, "../bad"),
    () => getCustomerFavoriteStore(origin, "bad", actor, "store-a"),
    () => setCustomerFavoriteStore(origin, "bad", actor, "store-a", false),
    () => setCustomerFavoriteStore(origin, bearer, actor, "../bad", false),
    () => setCustomerFavoriteStore(origin, bearer, actor, "store-a", "false"),
  ]) await assert.rejects(invoke());
  assert.deepEqual(calls, [
    [origin + collection + "?after=store-b", "GET", undefined],
    [origin + collection + "/store-a", "PUT", JSON.stringify({ favorite: false })],
  ]);
});

test("favorite admission rejects invalid actor representations before dispatch and on matching receipts", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return reply(state); });
  const malformed = ["", " actor", "actor ", "x\u0000y", "x\u0085y", "\ud800", "ع".repeat(65)];
  for (const id of malformed) {
    assert.throws(() => parseFavoriteStoreState({ ...state, actorId: id }, id, "store-a"), { status: 502 });
    assert.throws(() => parseFavoriteStorePage({ ...page, actorId: id }, id), { status: 502 });
    for (const invoke of [
      () => listCustomerFavoriteStores(origin, bearer, id),
      () => getCustomerFavoriteStore(origin, bearer, id, "store-a"),
      () => setCustomerFavoriteStore(origin, bearer, id, "store-a", true),
    ]) await assert.rejects(invoke(), { status: 401, code: "UNAUTHENTICATED" });
  }
  assert.equal(calls, 0);
  const valid = "ع".repeat(64);
  assert.deepEqual(parseFavoriteStoreState({ ...state, actorId: valid }, valid, "store-a"), { ...state, actorId: valid });
  assert.deepEqual(parseFavoriteStorePage({ ...page, actorId: valid }, valid), { ...page, actorId: valid });
});

test("favorite page admission requires valid cursor context and returns an independent exact projection", () => {
  for (const after of ["?", " ", "a".repeat(65), null])
    assert.throws(() => parseFavoriteStorePage(page, actor, after), { status: 502 });
  const incoming = { ...page, storeIds: [...page.storeIds] };
  const result = parseFavoriteStorePage(incoming, actor);
  incoming.storeIds.push("store-c");
  assert.deepEqual(result, page);
  assert.throws(() => parseFavoriteStorePage({ ...page, nextCursor: undefined }, actor), { status: 502 });
  assert.throws(() => parseFavoriteStorePage({ ...page, storeIds: Array(1) }, actor), { status: 502 });
});

test("favorite pages and receipts admit only exact own data and dense arrays", () => {
  let reads=0;
  const accessor=(value,key)=>Object.defineProperty({...value},key,{enumerable:true,get(){reads++;return value[key];}});
  const hidden=value=>Object.defineProperty({...value},"private",{value:true});
  const symbol=value=>({...value,[Symbol("private")]:true});
  const invalid={status:502,code:"OWNER_RESPONSE_INVALID"};
  for(const value of [accessor(state,"favorite"),hidden(state),symbol(state)])
    assert.throws(()=>parseFavoriteStoreState(value,actor,"store-a"),invalid);
  for(const value of [accessor(page,"actorId"),hidden(page),symbol(page),
    {...page,storeIds:Object.assign([...page.storeIds],{private:true})},
    {...page,storeIds:Object.defineProperty([...page.storeIds],"0",{enumerable:true,get(){reads++;return "store-a";}})}])
    assert.throws(()=>parseFavoriteStorePage(value,actor),invalid);
  assert.equal(reads,0);
});

test("all favorite owner projections preserve immutable actor, Store, cursor and desired-state evidence", async t => {
  const identityOrigin = "http://identity.bthwani.localhost:3211";
  const browserOrigin = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const session = { actorId: actor, role: "customer", familyId, sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const browser = createBrowserCustomerCommerce(identityOrigin, browserOrigin, session);
  const signal = () => new AbortController().signal;
  const ids = Array.from({ length: 20 }, (_, i) => "store-" + String(i + 1).padStart(2, "0"));
  let response;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identityOrigin + "/v1/browser/sessions/current")
      return reply({ enabled: true, renewalRequired: false, session: { actorId: actor, role: "customer", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    if (url === identityOrigin + "/v1/browser/sessions/owner-grant")
      return reply({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    assert.equal(init.headers.Authorization, "Bearer " + (url.startsWith(browserOrigin) ? grant : bearer));
    return reply(response);
  });
  function verifyPage(result, expected) {
    assert.deepEqual(result, expected);
    assert.ok(Object.isFrozen(result));
    assert.ok(Object.isFrozen(result.storeIds));
    assert.equal(Reflect.set(result, "actorId", "customer-b"), false);
    assert.equal(Reflect.set(result, "storeIds", ["foreign-store"]), false);
    assert.equal(Reflect.set(result, "nextCursor", "foreign-store"), false);
    assert.equal(Reflect.set(result.storeIds, "length", 0), false);
    assert.equal(Reflect.set(result.storeIds, String(result.storeIds.length), "foreign-store"), false);
    for (let i = 0; i < result.storeIds.length; i++) {
      assert.equal(Reflect.set(result.storeIds, String(i), "foreign-store"), false);
      assert.equal(Reflect.deleteProperty(result.storeIds, String(i)), false);
    }
    assert.deepEqual(result, expected);
  }
  function verifyState(result, expected) {
    assert.deepEqual(result, expected);
    assert.ok(Object.isFrozen(result));
    assert.equal(Reflect.set(result, "actorId", "customer-b"), false);
    assert.equal(Reflect.set(result, "storeId", "foreign-store"), false);
    assert.equal(Reflect.set(result, "favorite", !expected.favorite), false);
    assert.equal(Reflect.deleteProperty(result, "favorite"), false);
    assert.deepEqual(result, expected);
  }
  for (const [raw, after] of [
    [{ actorId: actor, storeIds: [] }, undefined],
    [{ actorId: actor, storeIds: ["store-a"] }, undefined],
    [{ actorId: actor, storeIds: ids, nextCursor: ids.at(-1) }, undefined],
    [{ actorId: actor, storeIds: ["store-21"] }, ids.at(-1)],
  ]) {
    response = raw;
    const detached = { ...raw, storeIds: [...raw.storeIds] };
    const parsed = parseFavoriteStorePage(detached, actor, after);
    detached.actorId = "customer-b";
    detached.storeIds.push("foreign-store");
    verifyPage(parsed, raw);
    verifyPage(await listCustomerFavoriteStores(origin, bearer, actor, after), raw);
    verifyPage((await browser.listFavorites(signal(), after)).value, raw);
  }
  for (const favorite of [true, false]) {
    response = { ...state, favorite };
    const raw = { ...response };
    const parsed = parseFavoriteStoreState(raw, actor, "store-a", favorite);
    raw.favorite = !favorite;
    verifyState(parsed, response);
    verifyState(await getCustomerFavoriteStore(origin, bearer, actor, "store-a"), response);
    verifyState(await setCustomerFavoriteStore(origin, bearer, actor, "store-a", favorite), response);
    verifyState((await browser.getFavorite(signal(), "store-a")).value, response);
    verifyState((await browser.setFavorite(signal(), "store-a", favorite)).value, response);
  }
});

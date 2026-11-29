import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import {
  dshOperations, getCustomerFavoriteStore, listCustomerFavoriteStores,
  parseFavoriteStorePage, parseFavoriteStoreState, setCustomerFavoriteStore,
} from "./index.ts";

const actor = "customer-a";
const bearer = Buffer.alloc(32, 13).toString("base64url");
const origin = "http://127.0.0.1:3202";
const collection = "/v1/customers/me/favorite-stores";
const item = collection + "/{storeID}";
const state = { actorId: actor, storeId: "store-a", favorite: true };
const page = { actorId: actor, storeIds: ["store-a", "store-b"] };
const reply = (value, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "no-store" },
});

const entry = new URL("../contracts/openapi/dsh.openapi.yaml", import.meta.url);
function resolve(value, file) {
  while (value?.$ref) {
    const [relative, pointer] = value.$ref.split("#");
    file = new URL(relative || file.href, file);
    value = pointer.slice(1).split("/").reduce(
      (node, key) => node[key.replaceAll("~1", "/").replaceAll("~0", "~")],
      YAML.parse(readFileSync(file, "utf8")),
    );
  }
  return { value, file };
}

test("favorite contract describes the exact owner error codes for each operation", () => {
  const paths = YAML.parse(readFileSync(entry, "utf8")).paths;
  const denial = {
    400: ["INVALID_REQUEST"],
    401: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
    403: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
    503: ["OWNER_UNAVAILABLE", "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
  };
  for (const [route, method, id, errors] of [
    [collection, "get", "listCurrentCustomerFavoriteStores", denial],
    [item, "get", "getCurrentCustomerFavoriteStore", denial],
    [item, "put", "setCurrentCustomerFavoriteStore", {
      ...denial,
      404: ["STORE_UNAVAILABLE"],
      503: [...denial[503], "OPERATION_RESULT_UNKNOWN"],
    }],
  ]) {
    const group = resolve(paths[route], entry);
    const operation = group.value[method];
    assert.equal(operation.operationId, id);
    assert.deepEqual(dshOperations[id], { method: method.toUpperCase(), path: route });
    assert.deepEqual(operation.security, [{ OpaqueSession: [] }]);
    assert.deepEqual(Object.keys(operation.responses).sort(), ["200", ...Object.keys(errors)].sort());
    for (const [status, expected] of Object.entries(errors)) {
      const response = resolve(operation.responses[status], group.file);
      const schema = resolve(response.value.content["application/json"].schema, response.file).value;
      assert.equal(schema.type, "object");
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(schema.required, ["error"]);
      const error = schema.properties.error;
      assert.deepEqual([...(error.enum ?? [error.const])].sort(), [...expected].sort(), method + " " + route + " " + status);
    }
  }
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

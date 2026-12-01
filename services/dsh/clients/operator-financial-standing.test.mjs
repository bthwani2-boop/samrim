import assert from "node:assert/strict";
import { test } from "node:test";
import * as dsh from "./index.ts";

const origin = "http://127.0.0.1:33222";
const token = Buffer.alloc(32, 19).toString("base64url");
const standing = { actorId: "operator-a", storeId: "store-a", relation: "DIRECT", ownerActorId: "merchant-a" };
const read = (signal) => dsh.readOperatorStoreFinancialStanding(origin, token, "store-a", "operator-a", signal);
const response = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

test("Finance standing binds the authenticated actor and requested Store on the generated owner GET", async t => {
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), origin + "/v1/operators/stores/store-a/financial-standing");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Authorization, "Bearer " + token);
    assert.equal(init.body, undefined);
    return response(standing);
  });
  assert.deepEqual(await read(), standing);
});

test("Finance standing rejects malformed, cross-actor, cross-Store and extra owner responses", async t => {
  let body;
  t.mock.method(globalThis, "fetch", async () => response(body));
  for (const value of [
    null, [], { ...standing, actorId: "operator-b" }, { ...standing, storeId: "store-b" },
    { ...standing, relation: "OTHER" }, { ...standing, ownerActorId: "x\n" },
    { ...standing, ownerActorId: "ع".repeat(65) }, { ...standing, published: true },
    { actorId: standing.actorId, storeId: standing.storeId, relation: standing.relation },
  ]) {
    body = value;
    await assert.rejects(read(), { status: 502 });
  }
});

test("Finance standing preserves owner denial, absence and unavailable distinctions", async t => {
  let status, code;
  t.mock.method(globalThis, "fetch", async () => response({ code }, status));
  for (const pair of [[401, "UNAUTHENTICATED"], [403, "STORE_OPERATION_FORBIDDEN"], [404, "STORE_NOT_FOUND"], [503, "STORE_OWNER_UNAVAILABLE"]]) {
    [status, code] = pair;
    await assert.rejects(read(), { status, code });
  }
});

test("Invalid selectors, invalid bearer and aborted reads never dispatch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => response(standing));
  for (const store of ["../x", "store-a\n", "", ["store-a"]]) {
    await assert.rejects(dsh.readOperatorStoreFinancialStanding(origin, token, store, "operator-a"), { status: 400 });
  }
  await assert.rejects(dsh.readOperatorStoreFinancialStanding(origin, token, "store-a", "operator-a\n"), { status: 400 });
  await assert.rejects(dsh.readOperatorStoreFinancialStanding(origin, "bad", "store-a", "operator-a"), { status: 401 });
  await assert.rejects(read(AbortSignal.abort()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(fetch.mock.callCount(), 0);
});

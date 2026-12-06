import assert from "node:assert/strict";
import { test } from "node:test";
import { createFavoriteStoresTransport } from "./favorite-stores-transport.web.ts";

const actorId = "synthetic-customer";
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const signal = () => AbortSignal.timeout(5000);
const ownerPath = "/v1/customers/me/favorite-stores";

test("direct favorites bind one foreground family and never relay or mutate a replacement session", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const idOrigin = "http://identity.bthwani.localhost:3211";
  const dshOrigin = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const principal = session();
  let family = familyId, favorite = false, loseFamily = false, writes = 0;
  const json = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });
  const operations = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === idOrigin + "/v1/browser/sessions/current") {
      assert.equal(init.credentials, "include");
      return json({ enabled: true, renewalRequired: false, session: principal, familyId: family });
    }
    if (url === idOrigin + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + family);
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.ok(url.startsWith(dshOrigin + ownerPath));
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    if (init.method === "PUT") {
      favorite = JSON.parse(init.body).favorite;
      writes++;
      if (loseFamily) family = replacement;
    }
    return json(url === dshOrigin + ownerPath
      ? { actorId, storeIds: favorite ? ["store-a"] : [] }
      : { actorId, storeId: "store-a", favorite });
  });
  const api = createFavoriteStoresTransport();
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", true), { code: "UNAUTHORIZED" });
  assert.equal(writes, 0);
  assert.deepEqual((await api.readFavoriteStores(signal())).value, { actorId, storeIds: [] });
  assert.equal((await api.readFavoriteStore(signal(), "store-a", actorId)).value.favorite, false);
  assert.equal((await api.writeFavoriteStore(signal(), actorId, "store-a", true)).value.favorite, true);
  loseFamily = true;
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", false), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(writes, 2);
  await assert.rejects(api.verifyFavoriteSession(signal(), actorId), { code: "UNAUTHORIZED" });
  await assert.rejects(api.readFavoriteStores(signal()), { code: "UNAUTHORIZED" });
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", true), { code: "UNAUTHORIZED" });
  assert.equal(writes, 2);
  assert.deepEqual(operations, ["listCurrentCustomerFavoriteStores", "getCurrentCustomerFavoriteStore", "setCurrentCustomerFavoriteStore", "setCurrentCustomerFavoriteStore"]);
  const nextVisit = createFavoriteStoresTransport();
  assert.equal((await nextVisit.readFavoriteStore(signal(), "store-a")).value.favorite, false);
});

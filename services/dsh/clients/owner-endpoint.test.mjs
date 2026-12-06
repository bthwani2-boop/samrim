import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { listOperatorCaptainInterest } from "./captain-interest.ts";
import { readApprovedCaptainStanding, requestCaptainApplication } from "./captain-standing.ts";
import { readCurrentCustomerCart, readCurrentCustomerCartMerchandiseEstimate } from "./customer-cart.ts";
import { readMerchantDSHStanding } from "./merchant-standing.ts";
import { endpoint, isIsolatedDshOrigin, isolatedNativeDshOrigin } from "./owner-endpoint.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { getPublicStore, publicStorefrontUrl } from "./public-discovery.ts";

function denied(action) {
  assert.throws(action, error => error instanceof DshPublicError &&
    error.status === 0 && error.code === "DSH_ENDPOINT_UNSAFE");
}

test("native emulator alias admission requires two distinct canonical emulator listeners", () => {
  const identity = "http://10.0.2.2:3211";
  const owner = "http://10.0.2.2:3212";
  assert.equal(isolatedNativeDshOrigin("android", false, identity, owner, true), owner);
  for (const address of [
    "http://10.0.2.2:80", "http://10.0.2.2:0", "http://10.0.2.2:65536",
    "http://10.0.2.2:03211", "http://10.0.2.2:3211/", "http://user@10.0.2.2:3211",
    "http://127.0.0.1:3211", "http://localhost:3211", "https://10.0.2.2:3211",
    "http://167772674:3211", "http://10.0.2.2:3211?alias", "http://10.0.2.2:3211#alias",
  ]) {
    assert.equal(isolatedNativeDshOrigin("android", false, address, owner, true), null, address);
    assert.equal(isolatedNativeDshOrigin("android", false, identity, address, true), null, address);
  }
  for (const physical of [true, null, undefined]) {
    assert.equal(isolatedNativeDshOrigin("android", physical, identity, owner, true), null);
  }
  assert.equal(isolatedNativeDshOrigin("android", false, identity, identity, true), null);
  assert.equal(isolatedNativeDshOrigin("ios", false, identity, owner, true), null);
});

test("DSH endpoint accepts only a configured HTTPS or local development origin", () => {
  for (const root of ["https://dsh.example", "https://dsh.example/",
    "http://localhost:3202", "http://127.0.0.1:3202", "http://10.0.2.2:3202"]) {
    assert.equal(endpoint(root, "/v1/public/stores").pathname, "/v1/public/stores");
  }
  assert.equal(endpoint("https://dsh.example", "/v1/operators/captains?status=PENDING&limit=2").search,
    "?status=PENDING&limit=2");
  const selected = encodeURIComponent("تجربة");
  assert.equal(endpoint("https://dsh.example", "/v1/operators/captains/" + selected + "/standing").pathname,
    "/v1/operators/captains/" + selected + "/standing");
});

test("DSH endpoint rejects root URLs with credentials, paths, search, fragments or unsafe schemes", () => {
  for (const baseUrl of [
    "https://operator:password@dsh.example",
    "https://dsh.example/private",
    "https://dsh.example/private/",
    "https://dsh.example/?token=from-old-session",
    "https://dsh.example/#old-owner",
    "http://dsh.example",
    "file:///etc/private",
    "ftp://dsh.example",
  ]) denied(() => endpoint(baseUrl, "/v1/public/stores"));
});

test("DSH endpoint rejects absolute, network-path, backslash and traversal owner paths", () => {
  for (const path of [
    "https://outside.example/v1/public/stores",
    "//outside.example/v1/public/stores",
    "/\\outside.example/v1/public/stores",
    "v1/public/stores",
    "/v1/../admin",
    "/v1/%2e%2e/admin",
    "/v1/.%2e/admin",
    "/v1/./admin",
    "/v1/public/stores#private",
    "/v1/public/stores\n",
  ]) denied(() => endpoint("https://dsh.example", path));
});

test("unsafe DSH root never dispatches an owner authenticated GET or public discovery", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    throw new Error("unsafe dispatch");
  });
  await assert.rejects(
    () => privateOwnerRequest("https://dsh.example/?old=secret",
      "/v1/stores/store-a/availability", Buffer.alloc(32, 7).toString("base64url"), "GET"),
    { code: "DSH_ENDPOINT_UNSAFE", status: 0 },
  );
  await assert.rejects(
    () => getPublicStore("https://dsh.example/private", "store-a"),
    { code: "DSH_ENDPOINT_UNSAFE", status: 0 },
  );
  assert.equal(calls, 0);
});

test("DSH rejects reserved destination port zero at every origin audience before dispatch", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("unexpected transport"); });
  const bearer = Buffer.alloc(32, 7).toString("base64url");
  for (const root of ["https://dsh.example:0", "http://localhost:0", "http://127.0.0.1:0", "http://10.0.2.2:0"]) {
    for (const origin of [root, root + "/"]) {
      denied(() => endpoint(origin, "/v1/public/stores"));
      assert.equal(publicStorefrontUrl("store-a", origin), null);
      assert.equal(isIsolatedDshOrigin(origin, "local"), false);
      await assert.rejects(getPublicStore(origin, "store-a"), { status: 0, code: "DSH_ENDPOINT_UNSAFE" });
      await assert.rejects(privateOwnerRequest(origin, "/v1/stores/store-a/availability", bearer, "GET"),
        { status: 0, code: "DSH_ENDPOINT_UNSAFE" });
    }
  }
  assert.equal(calls, 0);
  for (const root of ["https://dsh.example", "http://localhost", "http://127.0.0.1:1", "https://dsh.example:65535"]) {
    assert.equal(endpoint(root, "/v1/public/stores").origin, root);
    assert.equal(publicStorefrontUrl("store-a", root), root + "/storefront/store-a");
  }
});

test("unsafe path never dispatches even with a valid owner root and bearer", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("not allowed"); });
  await assert.rejects(
    () => privateOwnerRequest("http://localhost:3202",
      "//external.example/private", Buffer.alloc(32, 7).toString("base64url"), "GET"),
    { code: "DSH_ENDPOINT_UNSAFE", status: 0 },
  );
  assert.equal(calls, 0);
});

test("raw origin admission never normalizes hidden path or authority syntax", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    throw new Error("unexpected transport");
  });
  const bearer = "A".repeat(43);
  const bad = [
    "https://dsh.example/a/..", "https://dsh.example/%2e",
    "https:dsh.example", " https://dsh.example ", "https://@dsh.example",
    "https://dsh.example/?", "https://dsh.example/#", "https://dsh.example/.",
    "http://2130706433:3202", "http://127.1:3202", "https://dsh.example:443",
    "https://dsh.example\\",
  ];
  for (const origin of bad) {
    denied(() => endpoint(origin, "/v1/public/stores"));
    assert.equal(publicStorefrontUrl("store-a", origin), null, origin);
    await assert.rejects(readApprovedCaptainStanding(origin, bearer, "captain", "actor-1"),
      { status: 0, code: "DSH_ENDPOINT_UNSAFE" });
    await assert.rejects(requestCaptainApplication(origin, bearer, "actor-1"),
      { status: 0, code: "DSH_ENDPOINT_UNSAFE" });
    await assert.rejects(readMerchantDSHStanding(origin, bearer),
      { status: 503, code: "OWNER_UNAVAILABLE" });
  }
  let coercions = 0;
  const object = { toString() { coercions++; return "http://127.0.0.1:3202"; } };
  for (const origin of [object, ["http://127.0.0.1:3202"], new URL("https://dsh.example"), 42]) {
    assert.throws(() => endpoint(origin, "/v1/public/stores"), { code: "DSH_ENDPOINT_INVALID" });
    assert.equal(publicStorefrontUrl("store-a", origin), null);
    await assert.rejects(readApprovedCaptainStanding(origin, bearer, "captain", "actor-1"),
      { status: 0, code: "DSH_ENDPOINT_INVALID" });
    await assert.rejects(readMerchantDSHStanding(origin, bearer), { status: 503, code: "OWNER_UNAVAILABLE" });
    await assert.rejects(readCurrentCustomerCart(origin, bearer, "store-a", "actor-1", new AbortController().signal),
      { status: 503, code: "OWNER_UNAVAILABLE" });
  }
  for (const id of [null, undefined, ["store-a"], 123, object]) {
    await assert.rejects(readCurrentCustomerCart("http://127.0.0.1:3202", bearer, id, "actor-1", new AbortController().signal),
      { status: 503, code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(coercions, 0);
  assert.equal(calls, 0);
});

test("canonical origin policy preserves the narrower storefront and cart audiences", async t => {
  const bearer = "A".repeat(43);
  assert.equal(publicStorefrontUrl("store-a", "http://10.0.2.2:3202"), null);
  assert.equal(publicStorefrontUrl("store-a", "https://dsh.example/"), "https://dsh.example/storefront/store-a");
  assert.equal(endpoint("http://10.0.2.2:3202", "/v1/public/stores").href,
    "http://10.0.2.2:3202/v1/public/stores");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("unexpected transport"); });
  for (const origin of ["https://dsh.example", "http://localhost:3202", "http://127.0.0.1",
    "http://127.0.0.1:65536", "http://127.0.0.1:80", "http://127.0.0.1:3202/"]) {
    await assert.rejects(readCurrentCustomerCart(origin, bearer, "store-a", "actor-1", new AbortController().signal),
      { status: 503, code: "OWNER_UNAVAILABLE" });
  }
  for (const origin of ["", "not a URL"]) {
    await assert.rejects(readApprovedCaptainStanding(origin, bearer, "captain", "actor-1"),
      { status: 0, code: "DSH_ENDPOINT_INVALID" });
    await assert.rejects(readMerchantDSHStanding(origin, bearer), { status: 503, code: "OWNER_UNAVAILABLE" });
  }
  for (const version of [undefined, -1, 1.5]) {
    await assert.rejects(readCurrentCustomerCartMerchandiseEstimate(
      "http://127.0.0.1:3202", bearer, "store-a", "actor-1", version, new AbortController().signal),
      { status: 400, code: "INVALID_REQUEST" });
  }
  assert.equal(calls, 0);
});

test("private transport refuses credentials on undeclared owner routes or methods before dispatch", async t => {
  const calls = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }, {
    headers: { "Cache-Control": "no-store" },
  }));
  const bearer = "A".repeat(43);
  for (const [route, method] of [
    ["/v1/unknown", "GET"],
    ["/v1/public/stores", "GET"],
    ["/v1/stores/store-a/availability", "POST"],
    ["/v1/operators/captain-interest/123/contact", "GET"],
    ["/v1/operators/captain-interest//contact", "PATCH"],
  ]) {
    await assert.rejects(privateOwnerRequest("http://127.0.0.1:3202", route, bearer, method),
      { status: 0, code: "DSH_ENDPOINT_UNSAFE" });
  }
  assert.equal(calls.mock.callCount(), 0);
});

test("owner endpoint separates query data from its configured authority and path", () => {
  const origin = "http://127.0.0.1:3202";
  const params = new URLSearchParams({ city: "https://example.invalid/?x=1#fragment", before: "9007199254740991" });
  const target = endpoint(origin, "/v1/operators/captain-interest?" + params.toString());
  assert.equal(target.origin, origin);
  assert.equal(target.pathname, "/v1/operators/captain-interest");
  assert.equal(target.searchParams.get("city"), params.get("city"));
  assert.equal(target.searchParams.get("before"), params.get("before"));
});

test("real loopback HTTP preserves the selected owner route and denies undeclared credential destinations", async t => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method, target: req.url, bearer: req.headers.authorization });
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end('{"items":[]}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const bearer = "A".repeat(43);
  const city = "https://example.invalid/?x=1#fragment";
  await assert.rejects(privateOwnerRequest(base, "/v1/unregistered", bearer, "GET"),
    { code: "DSH_ENDPOINT_UNSAFE" });
  await assert.rejects(privateOwnerRequest(base, "/v1/operators/captain-interest", bearer, "POST"),
    { code: "DSH_ENDPOINT_UNSAFE" });
  assert.deepEqual(await listOperatorCaptainInterest(base, bearer, { city, before: Number.MAX_SAFE_INTEGER }), { items: [] });
  const expected = new URLSearchParams({ limit: "20", before: String(Number.MAX_SAFE_INTEGER), city });
  assert.deepEqual(calls, [{
    method: "GET", target: `/v1/operators/captain-interest?${expected}`, bearer: `Bearer ${bearer}`,
  }]);
});

test("isolated owner operations reject noncanonical origins without coercion", async t => {
  const { listCurrentCustomerCarts, listCurrentCustomerOrders, listCurrentMerchantStoreOrders, readOrderPreparation } = await import("./index.ts");
  let coercions = 0;
  const object = { toString() { coercions++; return "http://127.0.0.1:3202"; } };
  const calls = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected dispatch"); });
  const bearer = "A".repeat(43);
  const order = "order-00000000000000000000000000000001";
  for (const origin of [object, ["http://127.0.0.1:3202"], "http://127.0.0.1:80", "http://10.0.2.2:65536", "http://10.0.2.2:03202", "http://localhost:3202", "http://10.0.2.2:3202/", "https://outside.invalid"]) {
    for (const read of [
      () => listCurrentCustomerCarts(origin, bearer, "customer-a"),
      () => listCurrentCustomerOrders(origin, bearer, "customer-a"),
      () => listCurrentMerchantStoreOrders(origin, bearer, "customer-a", "store-a"),
      () => readOrderPreparation(origin, bearer, "store-a", order),
    ]) {
      await assert.rejects(read, { status: 503, code: "OWNER_UNAVAILABLE" });
    }
  }
  assert.equal(coercions, 0);
  assert.equal(calls.mock.callCount(), 0);
});

test("isolated DSH origin has explicit narrower wire and local device audiences", () => {
  for (const origin of ["http://127.0.0.1:3212", "http://10.0.2.2:3212"]) {
    assert.equal(isIsolatedDshOrigin(origin), true);
    assert.equal(isIsolatedDshOrigin(origin, "local"), true);
  }
  assert.equal(isIsolatedDshOrigin("http://localhost:3212"), false);
  assert.equal(isIsolatedDshOrigin("http://localhost:3212", "local"), true);
  let coercions = 0;
  const object = { toString() { coercions++; return "http://localhost:3212"; } };
  for (const origin of [object, [object], "https://localhost:3212", "http://localhost:0", "http://localhost:80", "http://localhost:03212", "http://localhost:3212/", "http://localhost:3212\n", "http://foreign.invalid:3212"]) {
    assert.equal(isIsolatedDshOrigin(origin), false);
    assert.equal(isIsolatedDshOrigin(origin, "local"), false);
  }
  assert.equal(coercions, 0);
});

test("native development admits the assigned Android ADB owner pair only", () => {
  const identity = "http://127.0.0.1:3211";
  const owner = "http://127.0.0.1:3212";
  assert.equal(isolatedNativeDshOrigin("android", true, identity, owner, true), owner);
  assert.equal(isolatedNativeDshOrigin("android", false, identity, owner, true), owner);
  assert.equal(isolatedNativeDshOrigin("android", false, "http://10.0.2.2:3211", "http://10.0.2.2:3212", false), null);
  for (const [platform, physical, i, d, development] of [
    ["android", true, identity, owner, false],
    ["android", true, identity, owner, undefined],
    ["ios", true, identity, owner, true],
    ["android", true, identity, "http://127.0.0.1:3213", true],
    ["android", true, "http://127.0.0.1:3212", identity, true],
    ["android", true, "http://127.0.0.1:3210", owner, true],
    ["android", true, identity, "http://localhost:3212", true],
    ["android", true, identity, "http://10.0.2.2:3212", true],
    ["android", true, identity, owner + "/", true],
    ["android", true, identity, "http://192.168.1.2:3212", true],
    ["android", true, "https://127.0.0.1:3211", owner, true],
    ["android", "false", identity, owner, true],
    ["android", 0, identity, owner, true],
  ]) assert.equal(isolatedNativeDshOrigin(platform, physical, i, d, development), null);
});

test("canonical Customer browser origin is a public storefront destination only", () => {
  const origin = "http://customer.bthwani.localhost:8081";
  assert.equal(publicStorefrontUrl("store-a", origin), origin + "/storefront/store-a");
  assert.equal(publicStorefrontUrl("store-a", origin + "/"), origin + "/storefront/store-a");
  denied(() => endpoint(origin, "/v1/public/stores"));
  assert.equal(isIsolatedDshOrigin(origin, "local"), false);
  for (const rejected of [
    "http://customer.bthwani.localhost", "http://customer.bthwani.localhost:8082",
    "http://customer.bthwani.localhost:08081", "http://customer.bthwani.localhost:0",
    "http://customer.bthwani.localhost.:8081", "http://CUSTOMER.bthwani.localhost:8081",
    "http://customer.bthwani.localhost.evil.invalid:8081",
    "http://merchant.bthwani.localhost:8082", "http://dsh.bthwani.localhost:3212",
    "http://user@customer.bthwani.localhost:8081",
    origin + "/private", origin + "/?", origin + "/#", origin + "/a/..",
  ]) {
    assert.equal(publicStorefrontUrl("store-a", rejected), null, rejected);
    denied(() => endpoint(rejected, "/v1/public/stores"));
  }
});

test("named DSH browser destination admits anonymous owner operations without admitting native credentials", async t => {
  const sdk = await import("./index.ts");
  const origin = "http://dsh.bthwani.localhost:3212";
  const store = {id:"store-a", name:"Store A", cityId:"sanaa", verticalId:"food", orderabilityStatus:"OPERATIONALLY_UNAVAILABLE", orderingAvailable:false};
  const offer = {id:"offer-a", storeId:store.id, name:"Offer A", variantId:"variant-a", priceYer:1200, available:true};
  const estimate = {storeId:store.id, offerId:offer.id, variantId:offer.variantId, quantity:2, unitYer:"1200", subtotalYer:"2400"};
  const page = items => ({items, revision:1});
  const interest = {name:"Test Captain", phone:"771234567", city:"Sanaa", district:"Test District", vehicleType:"MOTORCYCLE", plateRegistered:true, phoneType:"SMART", experienced:false};
  const rows = [
    ["/v1/public/cities", page(["sanaa"]), () => sdk.listPublicCities(origin)],
    ["/v1/public/verticals", page([{id:"food",storeCount:1}]), () => sdk.listPublicVerticals(origin,"sanaa")],
    ["/v1/public/stores", page([store]), () => sdk.listPublicStores(origin,"sanaa")],
    ["/v1/public/offers", page([{storeName:store.name,cityId:store.cityId,verticalId:store.verticalId,offer}]), () => sdk.listMarketplaceOffers(origin,"sanaa")],
    ["/v1/public/stores/store-a", store, () => sdk.getPublicStore(origin,store.id)],
    ["/v1/public/stores/store-a/offers", page([offer]), () => sdk.listPublicOffers(origin,store.id)],
    ["/v1/public/stores/store-a/offers/offer-a", offer, () => sdk.getPublicOffer(origin,store.id,offer.id)],
    ["/v1/public/stores/store-a/offers/offer-a/estimate", estimate, () => sdk.estimatePublicOffer(origin,store.id,offer.id,2)],
    ["/v1/captain-interest", {received:true}, () => sdk.submitCaptainInterest(origin,interest)],
  ];
  let selected;
  const fetch = t.mock.method(globalThis,"fetch",async (raw,init) => {
    const url = new URL(raw);
    assert.equal(url.origin,origin);
    assert.equal(url.pathname,selected[0]);
    assert.equal(init.credentials,"omit");
    assert.equal(init.redirect,"error");
    assert.equal(init.cache,"no-store");
    const headers = new Headers(init.headers);
    assert.equal(headers.has("Authorization"),false);
    assert.equal(headers.has("Cookie"),false);
    const post = url.pathname === "/v1/captain-interest";
    assert.equal(init.method,post?"POST":"GET");
    if(post) assert.deepEqual(JSON.parse(init.body),interest);
    return Response.json(selected[1],{status:post?202:200,headers:{"Cache-Control":"no-store"}});
  });
  for(selected of rows) assert.deepEqual(await selected[2](),selected[0]==="/v1/captain-interest"?undefined:selected[1]);
  assert.equal(fetch.mock.callCount(),rows.length);
  denied(() => endpoint(origin,"/v1/stores/store-a/availability"));
  for (const root of [origin, "https://dsh.example", "http://127.0.0.1:3212"]) {
    for (const path of ["/v1/stores/store-a/availability", "/v1/operators/captains", "/v1/captain-interest/private", "/v1/public/../private"]) {
      denied(() => endpoint(root, path, "anonymous-owner"));
    }
  }
  assert.equal(isIsolatedDshOrigin(origin,"local"),false);
  assert.equal(publicStorefrontUrl("store-a",origin),null);
  await assert.rejects(privateOwnerRequest(origin,"/v1/stores/store-a/availability",Buffer.alloc(32,7).toString("base64url"),"GET"),{code:"DSH_ENDPOINT_UNSAFE"});
  for(const bad of [
    "http://dsh.bthwani.localhost", "http://dsh.bthwani.localhost:0",
    "http://dsh.bthwani.localhost:03212", "http://dsh.bthwani.localhost.:3212",
    "http://DSH.bthwani.localhost:3212", "http://dsh.bthwani.localhost.evil.invalid:3212",
    "http://identity.bthwani.localhost:3211", "http://wlt.bthwani.localhost:3213",
    "http://user@dsh.bthwani.localhost:3212", origin+"/",origin+"/private",origin+"/?",origin+"/#",
  ]) {
    await assert.rejects(sdk.listPublicCities(bad),{code:"DSH_ENDPOINT_UNSAFE"},bad);
    await assert.rejects(sdk.submitCaptainInterest(bad,interest),{code:"DSH_ENDPOINT_UNSAFE"},bad);
  }
  assert.equal(fetch.mock.callCount(),rows.length);
});

test("DSH cursor domains are exact, bounded and non-coercing", async () => {
  const { isDshOpaqueCursor, isDshInt64VersionCursor, isDshSafeVersionCursor } = await import("./index.ts");
  for (const value of ["a", "A_b-1", "a".repeat(512)]) assert.equal(isDshOpaqueCursor(value), true);
  for (const value of ["", "a".repeat(513), "a/b", "a=", "a\n", "ع", null, ["a"]]) assert.equal(isDshOpaqueCursor(value), false);
  for (const [value, safe, int64] of [
    ["1", true, true], ["9007199254740991", true, true], ["9007199254740992", false, true],
    ["9223372036854775807", false, true], ["9223372036854775808", false, false],
    ["0", false, false], ["01", false, false], ["1e2", false, false], ["1\n", false, false],
    ["+1", false, false], [" 1", false, false], [1, false, false], [null, false, false],
    [["1"], false, false], ["9".repeat(20), false, false],
  ]) {
    assert.equal(isDshSafeVersionCursor(value), safe, String(value));
    assert.equal(isDshInt64VersionCursor(value), int64, String(value));
  }
});

test("fixed ADB reverse topology does not depend on device classification", () => {
  const identity = "http://127.0.0.1:3211";
  const dsh = "http://127.0.0.1:3212";
  for (const device of [true, false, null, undefined]) {
    assert.equal(isolatedNativeDshOrigin("android", device, identity, dsh, true), dsh);
    assert.equal(isolatedNativeDshOrigin("android", device, identity, "https://foreign.example", true), null);
    assert.equal(isolatedNativeDshOrigin("android", device, identity, "http://127.0.0.1:3213", true), null);
    assert.equal(isolatedNativeDshOrigin("android", device, identity, dsh, false), null);
  }
  for (const device of [true, null, undefined, "false", 0]) {
    assert.equal(isolatedNativeDshOrigin("android", device, "http://10.0.2.2:3211", "http://10.0.2.2:3212", true), null);
  }
});

test("browser build destination defaults only when absent and never repairs explicit settings", async () => {
  const { resolveDshBrowserOrigin } = await import("./index.ts");
  assert.equal(resolveDshBrowserOrigin(undefined), "http://dsh.bthwani.localhost:3212");
  for (const configured of ["", "http://dsh.bthwani.localhost:4219", "http://foreign.invalid:3219", " http://dsh.bthwani.localhost:3212", "http://dsh.bthwani.localhost:3212/path"]) {
    assert.equal(resolveDshBrowserOrigin(configured), configured);
  }
});

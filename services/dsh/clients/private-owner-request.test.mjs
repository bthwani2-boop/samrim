import assert from "node:assert/strict";
import { test } from "node:test";
import { dshBrowserGrantRoles, dshBrowserRequestShapes, dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { browserOwnerRequest, createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";

const origin = "http://127.0.0.1:3202";
const bearer = Buffer.alloc(32, 7).toString("base64url");
const path = "/v1/stores/store-a/availability";
const change = { operationId: "operation-1234", expectedVersion: 2, reason: "synthetic" };
function json(body = { storeId: "store-a" }, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
async function errorCode(task, status, code) {
  await assert.rejects(task, err => err instanceof DshPublicError &&
    err.status === status && err.code === code);
}

test("private owner GET network failure stays unavailable, PATCH is unknown without a retry", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls.push(options.method);
    throw new Error("connection lost, PATCH may have committed");
  });
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET"), 0, "OWNER_NETWORK_UNAVAILABLE");
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    0, "OPERATION_RESULT_UNKNOWN");
  assert.deepEqual(calls, ["GET", "PATCH"]);
});

test("owner-authored read-only POSTs retain the request body and read failure semantics", async t => {
  const reads = [
    ["/v1/operators/cities/sanaa/delivery-policy/preview", "code", "OPERATIONAL_POLICY_UNAVAILABLE"],
    ["/v1/carts/store-a/checkout-review", "error", "OWNER_UNAVAILABLE"],
  ];
  let response;
  let failure;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls.push(options);
    if (failure) throw failure;
    return response;
  });
  for (const [route, field, unavailable] of reads) {
    const invoke = signal => privateOwnerRequest(origin, route, bearer, "POST", change, signal);
    const cancelled = new AbortController();
    cancelled.abort();
    const before = calls.length;
    await errorCode(() => invoke(cancelled.signal), 0, "OWNER_RESPONSE_STALE");
    assert.equal(calls.length, before);
    failure = new Error("connection lost");
    await errorCode(invoke, 0, "OWNER_NETWORK_UNAVAILABLE");
    failure = null;
    response = json({ [field]: unavailable }, 503);
    await errorCode(invoke, 503, unavailable);
    response = new Response("not JSON", { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    await errorCode(invoke, 502, "OWNER_RESPONSE_INVALID");
    response = json({ admitted: true });
    assert.deepEqual(await invoke(), { admitted: true });
    assert.equal(calls.length, before + 4);
    assert.ok(calls.slice(before).every(call => call.method === "POST" &&
      JSON.stringify(JSON.parse(call.body)) === JSON.stringify(change)));
  }
  const write = () => privateOwnerRequest(origin, "/v1/carts/store-a/checkout-intents/operation-1234", bearer, "POST", change);
  failure = new Error("connection lost after dispatch");
  await errorCode(write, 0, "OPERATION_RESULT_UNKNOWN");
  failure = null;
  response = json({ error: "OWNER_UNAVAILABLE" }, 503);
  await errorCode(write, 503, "OPERATION_RESULT_UNKNOWN");
});

test("private GET aborted before dispatch is stale and never sent", async t => {
  let dispatched = false;
  t.mock.method(globalThis, "fetch", async () => { dispatched = true; return json(); });
  const controller = new AbortController();
  controller.abort();
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET", undefined, controller.signal),
    0, "OWNER_RESPONSE_STALE");
  assert.equal(dispatched, false);
});

test("cancelled GET fetch rejection never leaks a raw AbortError into a new account", async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    throw new DOMException("aborted", "AbortError");
  });
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET", undefined, controller.signal),
    0, "OWNER_RESPONSE_STALE");
});

function abortingReply(controller, status = 200) {
  return new Response(new ReadableStream({
    pull(stream) {
      controller.abort();
      stream.close();
    },
  }, { highWaterMark: 0 }), { status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

test("cancelled GET response body cannot authorize a stale Store view", async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => abortingReply(controller));
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET", undefined, controller.signal),
    0, "OWNER_RESPONSE_STALE");
});

test("cancelled PATCH response body stays unknown, never a confirmed success", async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => abortingReply(controller));
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change, controller.signal),
    0, "OPERATION_RESULT_UNKNOWN");
});

test("cancelled PATCH after the owner sends 409 must not update a newer Store context", async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => abortingReply(controller, 409));
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change, controller.signal),
    0, "OPERATION_RESULT_UNKNOWN");
});

test("oversized chunked owner replies are stopped before reading the rest", { timeout: 1000 }, async t => {
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(96 * 1024 + 1));
    },
    cancel() { cancelled = true; },
  }), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }));
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    502, "OPERATION_RESULT_UNKNOWN");
  assert.equal(cancelled, true);
});

test("multibyte owner text within the existing text limit remains readable", async t => {
  const result = { value: "ش".repeat(20000) };
  t.mock.method(globalThis, "fetch", async () => json(result));
  assert.deepEqual(await privateOwnerRequest(origin, path, bearer, "GET"), result);
});

test("a body on an undeclared successful HTTP status cannot confirm a write", async t => {
  t.mock.method(globalThis, "fetch", async () => json({ replay: false }, 201));
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    502, "OPERATION_RESULT_UNKNOWN");
});

test("owner can never authorize a private response missing no-store", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ storeId: "store-a" }));
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET"),
    502, "OWNER_RESPONSE_INVALID");
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    502, "OPERATION_RESULT_UNKNOWN");
});

test("confirmed 409 is a real version conflict, while 503 PATCH is uncertain", async t => {
  let status = 409;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return json({ code: status === 409 ? "STORE_AVAILABILITY_VERSION_CONFLICT" : "OWNER_UNAVAILABLE" }, status);
  });
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    409, "STORE_AVAILABILITY_VERSION_CONFLICT");
  status = 503;
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    503, "OPERATION_RESULT_UNKNOWN");
  assert.equal(calls, 2, "no automatic idempotency-unsafe retry");
});

test("GET and PATCH succeed only for uncached owner JSON and use an opaque bearer", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return json({ version: 3 });
  });
  assert.deepEqual(await privateOwnerRequest(origin, path, bearer, "GET"), { version: 3 });
  assert.deepEqual(await privateOwnerRequest(origin, path, bearer, "PATCH", change), { version: 3 });
  assert.deepEqual(calls.map(call => call.options.method), ["GET", "PATCH"]);
  assert.ok(calls.every(call => call.options.credentials === "omit" &&
    call.options.cache === "no-store" && call.options.redirect === "error" &&
    call.options.headers.Authorization === `Bearer ${bearer}`));
  assert.deepEqual(JSON.parse(calls[1].options.body), change);
});

test("malformed successful response remains invalid GET and uncertain PATCH", async t => {
  let res = new Response("<html>not owner JSON</html>", { status: 200,
    headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async () => res);
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET"),
    502, "OWNER_RESPONSE_INVALID");
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    502, "OPERATION_RESULT_UNKNOWN");
  res = new Response("not json", { status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET"),
    502, "OWNER_RESPONSE_INVALID");
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change),
    502, "OPERATION_RESULT_UNKNOWN");
});

test("shared private transport rejects malformed bearer without coercion or dispatch", async t => {
  const calls = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected dispatch"));
  for (const token of [null, [], [bearer], bearer.slice(0, -1) + "B", "", bearer + " ", "a b", 7, {}, undefined]) {
    await errorCode(() => privateOwnerRequest(origin, path, token, "GET"), 401, "UNAUTHENTICATED");
    await errorCode(() => privateOwnerRequest(origin, path, token, "PATCH", change), 401, "UNAUTHENTICATED");
  }
  assert.equal(calls.mock.callCount(), 0);
});

test("private rejection is confirmed only by exact owner evidence", async t => {
  const cases = [
    [409, { code: "STORE_AVAILABILITY_VERSION_CONFLICT" }, { "Cache-Control": "no-cache" }],
    [400, { code: "arbitrary owner detail" }],
    [403, { code: "STORE_AVAILABILITY_VERSION_CONFLICT" }],
    [409, { code: "STORE_AVAILABILITY_VERSION_CONFLICT", error: "OTHER" }],
    [409, { code: "STORE_PROFILE_VERSION_CONFLICT" }],
    [409, { error: "STORE_AVAILABILITY_VERSION_CONFLICT" }],
    [409, { code: "STORE_AVAILABILITY_VERSION_CONFLICT", detail: "private" }],
  ];
  for (const [status, body, headers] of cases) {
    const mock = t.mock.method(globalThis, "fetch", async () => json(body, status, headers));
    await errorCode(() => privateOwnerRequest(origin, path, bearer, "PATCH", change), 502, "OPERATION_RESULT_UNKNOWN");
    await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET"), 502, "OWNER_RESPONSE_INVALID");
    assert.equal(mock.mock.callCount(), 2);
    mock.mock.restore();
  }
});

test("private rejection evidence is bound to the requested operation and owner family", async t => {
  const cases = [
    ["/v1/stores/store-a/availability", "PATCH", 409, { code: "STORE_AVAILABILITY_VERSION_CONFLICT" }],
    ["/v1/stores/store-a/profile", "PATCH", 409, { code: "STORE_PROFILE_VERSION_CONFLICT" }],
    ["/v1/operators/employees", "POST", 409, { code: "EMPLOYEE_OPERATION_REUSED" }],
    ["/v1/operators/captains/actor-a/standing", "PATCH", 409, { error: "CAPTAIN_STANDING_VERSION_CONFLICT" }],
    ["/v1/customers/me/favorite-stores/store-a", "PUT", 404, { error: "STORE_UNAVAILABLE" }],
    ["/v1/addresses/address-a", "PUT", 409, { error: "ADDRESS_VERSION_CONFLICT" }],
  ];
  for (const [route, method, status, body] of cases) {
    const mock = t.mock.method(globalThis, "fetch", async () => json(body, status));
    const code = body.code ?? body.error;
    await errorCode(() => privateOwnerRequest(origin, route, bearer, method, change), status, code);
    await errorCode(() => privateOwnerRequest(origin, route, bearer, "GET"), 502, "OWNER_RESPONSE_INVALID");
    mock.mock.restore();
  }
});

test("unrecognised route is denied before dispatch and unavailable error cannot confer definitive rejection", async t => {
  let response = json({ code: "STORE_NOT_FOUND" }, 404);
  const mock = t.mock.method(globalThis, "fetch", async () => response);
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET"), 404, "STORE_NOT_FOUND");
  response = json({ code: "STORE_NOT_FOUND" }, 404);
  await errorCode(() => privateOwnerRequest(origin, "/v1/operators/cities/sanaa/delivery-policy", bearer, "GET"), 502, "OWNER_RESPONSE_INVALID");
  response = json({ code: "STORE_NOT_FOUND" }, 404);
  await errorCode(() => privateOwnerRequest(origin, "/v1/unknown", bearer, "GET"), 0, "DSH_ENDPOINT_UNSAFE");
  response = json({ code: "private server detail" }, 500);
  await errorCode(() => privateOwnerRequest(origin, path, bearer, "GET"), 503, "OWNER_UNAVAILABLE");
  assert.equal(mock.mock.callCount(), 3);
});

test("DSH rejects header delivery at or beyond the elapsed deadline before its timer", async t => {
  for (const method of ["GET", "PATCH"]) {
    for (const delay of [10000, 10001]) {
      for (const status of [200, 409]) {
        await t.test(method + "/" + delay + "/" + status, async t => {
          let elapsed = 0, cancelled = 0, calls = 0, reads = 0;
          let transport;
          const caller = new AbortController();
          t.mock.method(performance, "now", () => elapsed);
          t.mock.method(globalThis, "fetch", async (_url, init) => {
            calls++;
            transport = init.signal;
            elapsed = delay;
            return new Response(new ReadableStream({
              pull(stream) {
                reads++;
                stream.enqueue(new TextEncoder().encode(JSON.stringify(status === 200 ?
                  { storeId: "store-a" } : { code: "STORE_AVAILABILITY_VERSION_CONFLICT" })));
                stream.close();
              },
              cancel() { cancelled++; },
            }, { highWaterMark: 0 }), {
              status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
            });
          });
          await errorCode(() => privateOwnerRequest(origin, path, bearer, method,
            method === "PATCH" ? change : undefined, caller.signal),
            0, method === "PATCH" ? "OPERATION_RESULT_UNKNOWN" : "OWNER_NETWORK_UNAVAILABLE");
          assert.equal(transport.aborted, true);
          assert.equal(caller.signal.aborted, false);
          assert.equal(cancelled, 1);
          assert.equal(reads, 0);
          assert.equal(calls, 1);
          t.mock.restoreAll();
          t.mock.method(globalThis, "fetch", async () => json({ recovered: true }));
          assert.deepEqual(await privateOwnerRequest(origin, path, bearer, method,
            method === "PATCH" ? change : undefined, caller.signal), { recovered: true });
        });
      }
    }
  }
});

// The owner selects the URL before the presentation callback runs. That
// callback is not authority: it may synchronously invalidate the visit,
// grant, session or origin. No private request may leave after that change.
test("browser DSH dispatch rechecks exact admission after presentation callback", async t => {
  for (const invalidation of ["grant-wall", "grant-monotonic", "grant-during-issue", "session-wall", "origin", "abort"]) {
    await t.test(invalidation, async t => {
      const identity = "http://identity.bthwani.localhost:3211";
      const dsh = "http://dsh.bthwani.localhost:3212";
      const actorId = "operator-boundary";
      const familyId = "12345678-1234-4234-8234-123456789abc";
      const grant = Buffer.alloc(68, 7).toString("base64url");
      const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
      const location = { origin: "http://localhost:13000" };
      Object.defineProperty(globalThis, "location", { configurable: true, value: location });
      t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
      let wall = Date.now(), elapsed = 0;
      t.mock.method(Date, "now", () => wall);
      t.mock.method(performance, "now", () => elapsed);
      const session = { actorId, role: "operator", sessionExpiresAt: new Date(wall + 60000).toISOString() };
      const controller = new AbortController();
      const body = { operationId: "catalog-boundary", expectedVersion: 0, active: true, reason: "Review" };
      let ownerCalls = 0, callbackCalls = 0;
      t.mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        if (url === identity + "/v1/browser/sessions/current")
          return json({ enabled: true, renewalRequired: false, session, familyId });
        if (url === identity + "/v1/browser/sessions/owner-grant") {
          const expiresAt = new Date(wall + (invalidation === "grant-during-issue" ? 1000 : 15000)).toISOString();
          if (invalidation === "grant-during-issue") { elapsed = 1000; wall -= 1000; }
          return json({ grant, expiresAt });
        }
        assert.equal(url, dsh + "/v1/operators/verticals/food");
        ownerCalls++;
        return json({ actorId, operationId: body.operationId, vertical: { id: "food", active: true, version: 1 }, replay: false });
      });
      const { execute } = createBrowserDshAccess(identity, dsh, { ...session, familyId }, ["operator"]);
      await assert.rejects(execute(controller.signal, "changeOperatorCatalogVertical", "/v1/operators/verticals/food", body,
        value => value, undefined, () => {
          callbackCalls++;
          if (invalidation === "grant-wall") wall += 15000;
          if (invalidation === "grant-monotonic") elapsed += 15000;
          if (invalidation === "session-wall") wall += 60000;
          if (invalidation === "origin") location.origin = "http://foreign.localhost:13000";
          if (invalidation === "abort") controller.abort();
        }));
      assert.equal(callbackCalls, invalidation === "grant-during-issue" ? 0 : 1);
      assert.equal(ownerCalls, 0, "stale authorization escaped to DSH");
    });
  }
});

test("catalog operations never inherit Store-registration failure semantics", async t => {
  let reply;
  t.mock.method(globalThis, "fetch", async () => reply);
  const catalog = "/v1/stores/store-a/catalog";
  const imports = "/v1/stores/store-a/catalog-imports/import-0001";
  for (const [method, route] of [
    ["GET",catalog], ["POST",catalog], ["PATCH",catalog+"/offer-a"],
    ["POST",catalog+"/shared-offers"], ["GET",imports], ["PUT",imports], ["PATCH",imports],
  ]) {
    const read = method === "GET";
    const invoke = () => privateOwnerRequest(origin,route,bearer,method,read ? undefined : change);
    reply = json({code:"INVALID_OPERATIONAL_CHANGE"},400);
    await errorCode(invoke,400,"INVALID_OPERATIONAL_CHANGE");
    reply = json({code:"INVALID_STORE_REGISTRATION"},400);
    await errorCode(invoke,502,read ? "OWNER_RESPONSE_INVALID" : "OPERATION_RESULT_UNKNOWN");
  }
  reply = json({code:"INVALID_STORE_REGISTRATION"},400);
  await errorCode(() => privateOwnerRequest(origin,"/v1/stores",bearer,"POST",change),400,"INVALID_STORE_REGISTRATION");
});

test("operation identifiers are admitted before native or browser credential dispatch", async t => {
  const dsh = "http://dsh.bthwani.localhost:3212";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const location = { origin: "http://customer.bthwani.localhost:8081" };
  Object.defineProperty(globalThis, "location", { configurable: true, value: location });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const paths = [
    ["customer", "/v1/carts/store-a/checkout-intents/"],
    ["customer", "/v1/customers/me/multi-store-checkouts/"],
    ["merchant", "/v1/store-registration-receipts/"],
    ["merchant", "/v1/stores/store-a/catalog-imports/"],
  ];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => { calls.push([url, options.method]); return json({ admitted: true }); });
  for (const [role, prefix] of paths) {
    location.origin = "http://" + role + ".bthwani.localhost:" + (role === "customer" ? "8081" : "8082");
    for (const id of ["short", "x".repeat(129), "operation%0A", "operation%2F", "operation%61", "operation:invalid", "operation/foreign"]) {
      const before = calls.length;
      assert.throws(() => browserOwnerRequest(dsh, prefix + id, grant, "GET", undefined, undefined, 4096), { code: "DSH_ENDPOINT_UNSAFE" });
      await errorCode(() => privateOwnerRequest(origin, prefix + id, bearer, "GET"), 0, "DSH_ENDPOINT_UNSAFE");
      assert.equal(calls.length, before);
    }
    for (const id of ["A0._-xyz", "x".repeat(128)]) {
      const before = calls.length;
      assert.deepEqual(await browserOwnerRequest(dsh, prefix + id, grant, "GET", undefined, undefined, 4096), { admitted: true });
      assert.deepEqual(await privateOwnerRequest(origin, prefix + id, bearer, "GET"), { admitted: true });
      assert.equal(calls.length, before + 2);
    }
  }
  location.origin = "http://customer.bthwani.localhost:8081";
  const list = "/v1/carts/store-a/checkout-intents?after=";
  for (const id of ["short", "operation%61", "operation+other", "operation&role=other", "operation%0A"]) {
    const before = calls.length;
    assert.throws(() => browserOwnerRequest(dsh, list + id, grant, "GET", undefined, undefined, 4096), { code: "DSH_ENDPOINT_UNSAFE" });
    assert.equal(calls.length, before);
  }
  assert.deepEqual(await browserOwnerRequest(dsh, list + "A0._-xyz", grant, "GET", undefined, undefined, 4096), { admitted: true });
});

test("browser grant must be a canonical Identity string without coercion at the DSH boundary",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://customer.bthwani.localhost:8081"}});
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  const grant=Buffer.alloc(68,7).toString("base64url"),dsh="http://dsh.bthwani.localhost:3212";
  const fetch=t.mock.method(globalThis,"fetch",async()=>json({admitted:true}));
  let coerced=0;
  const object={toString(){coerced++;return grant}};
  for(const invalid of [object,new String(grant),[grant],null,grant+"\n",grant.slice(0,-1)+"B",grant.slice(0,-1)]){
    assert.throws(()=>browserOwnerRequest(dsh,"/v1/addresses",invalid,"GET",undefined,undefined,4096),{code:"DSH_ENDPOINT_UNSAFE"});
  }
  assert.equal(coerced,0);
  assert.equal(fetch.mock.callCount(),0);
  assert.deepEqual(await browserOwnerRequest(dsh,"/v1/addresses",grant,"GET",undefined,undefined,4096),{admitted:true});
  assert.equal(fetch.mock.callCount(),1);
});

test("browser grant selection rejects a different contracted route before Identity dispatch", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("mismatched operation reached an owner"));
  const { execute } = createBrowserDshAccess("http://identity.bthwani.localhost:3211", "http://dsh.bthwani.localhost:3212", {
    actorId: "operator-boundary", role: "operator", familyId: "12345678-1234-4234-8234-123456789abc", sessionExpiresAt: new Date(Date.now()+60000).toISOString(),
  }, ["operator"]);
  for (const [operation, route] of [
    ["getCityDeliveryPolicy", "/v1/operators/cities/sanaa/store-availability-policy"],
    ["listCompanyEmployees", "/v1/operators/verticals"],
    ["getCurrentCaptainStanding", "/v1/captains/me/standing"],
    ["getCityDeliveryPolicy", "http://dsh.bthwani.localhost:3212/v1/operators/cities/sanaa/delivery-policy"],
  ]) await errorCode(() => execute(new AbortController().signal, operation, route, undefined, value => value), 0, "DSH_ENDPOINT_UNSAFE");
  assert.equal(fetch.mock.callCount(),0);
});

test("every DSH browser entrypoint rejects malformed Identity receipts without invoking accessors or dispatching", async t => {
  const sdk = await import("./index.ts");
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const signal = new AbortController().signal;
  const calls = [
    ["customer", s => sdk.createBrowserCustomerCommerce(identity, dsh, s)],
    ["customer", s => sdk.createBrowserCustomerOrders(identity, dsh, s)],
    ["customer", s => sdk.createBrowserActorNotifications(identity, dsh, s)],
    ["captain", s => sdk.createBrowserActorNotifications(identity, dsh, s)],
    ["captain", s => sdk.readBrowserCaptainStanding(identity, dsh, s, signal)],
    ["merchant", s => sdk.readBrowserMerchantDSHStanding(identity, dsh, s, signal)],
    ["merchant", s => sdk.createBrowserMerchantCatalogImport(identity, dsh, s)],
    ["merchant", s => sdk.createBrowserMerchantCatalog(identity, dsh, s)],
    ["merchant", s => sdk.createBrowserMerchantStoreProfile(identity, dsh, s)],
    ["merchant", s => sdk.createBrowserMerchantRegistration(identity, dsh, s)],
    ["merchant", s => sdk.createBrowserStoreAvailability(identity, dsh, s)],
    ["merchant", s => sdk.createBrowserEmployees(identity, dsh, s, { kind: "merchant", storeId: "store-a" })],
    ["operator", s => sdk.createBrowserStoreAvailability(identity, dsh, s)],
    ["operator", s => sdk.createBrowserEmployees(identity, dsh, s, { kind: "company" })],
    ["operator", s => sdk.createBrowserCaptainInterest(identity, dsh, s)],
    ["operator", s => sdk.createBrowserOperatorPolicies(identity, dsh, s)],
    ["operator", s => sdk.createBrowserCaptainReview(identity, dsh, s)],
    ["operator", s => sdk.createBrowserOperatorCatalog(identity, dsh, s)],
    ["operator", s => sdk.readBrowserOperatorStoreFinancialStanding(identity, dsh, s, "store-a", signal)],
    ["operator", s => sdk.createBrowserOperatorPublicationReview(identity, dsh, s)],
    ["operator", s => sdk.createBrowserOperatorOrderPreparation(identity, dsh, s)],
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid receipt dispatched"));
  let accessed = 0;
  for (const [role, create] of calls) {
    const valid = { actorId: role + "-a", role, familyId: "12345678-1234-4234-8234-123456789abc",
      sessionExpiresAt: new Date(Date.now()+60000).toISOString() };
    for (const field of ["actorId", "role", "familyId", "sessionExpiresAt"]) {
      const accessor = { ...valid };
      Object.defineProperty(accessor, field, { enumerable: true, get() { accessed++; return valid[field]; } });
      await assert.rejects(async () => create(accessor), { status: 401 });
    }
    for (const invalid of [null, Object.create(valid), { ...valid, extra: true },
      Object.defineProperty({ ...valid }, "hidden", { value: true }),
      { ...valid, familyId: "invalid-family" }, { ...valid, sessionExpiresAt: "invalid" },
      { ...valid, role: "foreign" }]) {
      await assert.rejects(async () => create(invalid), { status: 401 });
    }
  }
  assert.equal(accessed, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("DSH browser access exposes the same frozen detached receipt used for grant settlement", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const receipt = { actorId: "customer-a", role: "customer", familyId, sessionExpiresAt: new Date(Date.now()+60000).toISOString() };
  const original = { ...receipt };
  const access = createBrowserDshAccess(identity, dsh, receipt, ["customer"]);
  assert.notEqual(access.session, receipt);
  assert.ok(Object.isFrozen(access) && Object.isFrozen(access.session));
  assert.deepEqual(access.session, original);
  Object.assign(receipt, { actorId: "customer-b", role: "merchant", familyId: "12345678-1234-4234-8234-123456789abd" });
  let ownerCalls = 0;
  const grant = Buffer.alloc(68, 7).toString("base64url");
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url) === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: { actorId: original.actorId, role: original.role, sessionExpiresAt: original.sessionExpiresAt }, familyId });
    }
    if (String(url) === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:customer-a:" + familyId);
      return json({ grant, expiresAt: new Date(Date.now()+15000).toISOString() });
    }
    assert.equal(String(url), dsh + "/v1/addresses");
    ownerCalls++;
    return json({ actorId: original.actorId, items: [] });
  });
  const result = await access.execute(new AbortController().signal, "listCurrentCustomerAddresses", "/v1/addresses", undefined, value => {
    assert.equal(value.actorId, access.session.actorId);
    return value;
  });
  assert.deepEqual(result.value, { actorId: "customer-a", items: [] });
  assert.equal(ownerCalls, 1);
});

test("DSH retains the time observed by Identity throughout the same browser grant exchange", async t => {
  for (const phase of ["dispatch", "settlement"]) await t.test(phase, async t => {
    const identity = "http://identity.bthwani.localhost:3211";
    const dsh = "http://dsh.bthwani.localhost:3212";
    const familyId = "12345678-1234-4234-8234-123456789abc";
    const grant = Buffer.alloc(68, 7).toString("base64url");
    const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", {configurable:true,value:{origin:"http://localhost:13000"}});
    t.after(() => prior ? Object.defineProperty(globalThis,"location",prior) : Reflect.deleteProperty(globalThis,"location"));
    const start = Date.now();
    let wall = start, elapsed = 0, observations = 0, writes = 0;
    t.mock.method(Date,"now",()=>wall);
    t.mock.method(performance,"now",()=>elapsed);
    const session = {actorId:"operator-a",role:"operator",sessionExpiresAt:new Date(start+60000).toISOString()};
    t.mock.method(globalThis,"fetch",async input => {
      const url = String(input);
      if (url === identity + "/v1/browser/sessions/current") {
        if (++observations === 1) wall = start+10000;
        return json({enabled:true,renewalRequired:false,session,familyId});
      }
      if (url === identity + "/v1/browser/sessions/owner-grant") {
        wall = start;
        return json({grant,expiresAt:new Date(start+15000).toISOString()});
      }
      assert.equal(url,dsh+"/v1/operators/verticals/food");
      writes++;
      if (phase === "settlement") elapsed += 5001;
      return json({actorId:session.actorId});
    });
    const access = createBrowserDshAccess(identity,dsh,{...session,familyId},["operator"]);
    await assert.rejects(access.execute(new AbortController().signal,"changeOperatorCatalogVertical","/v1/operators/verticals/food",
      {operationId:"catalog-boundary",expectedVersion:0,active:true,reason:"Review"},value=>value,undefined,
      ()=>{if(phase==="dispatch")elapsed+=5001;}),phase==="settlement"?{code:"OPERATION_RESULT_UNKNOWN"}:{code:"OWNER_UNAVAILABLE"});
    assert.equal(writes,phase==="dispatch"?0:1);
  });
});

test("every generated browser operation admits its own method, role, query and body before Identity", async t => {
  const identity = "http://identity.bthwani.localhost:3211", dsh = "http://dsh.bthwani.localhost:3212";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const location = { origin: "" };
  Object.defineProperty(globalThis, "location", { configurable: true, value: location });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const origins = { customer: "http://customer.bthwani.localhost:8081", merchant: "http://merchant.bthwani.localhost:8082", captain: "http://captain.bthwani.localhost:8083", operator: "http://localhost:13000" };
  const selectors = { storeID: "store-a", cityID: "sanaa", verticalID: "vertical-a", categoryID: "category-a", offerID: "offer-0001", runID: "run-1234", operationID: "operation-1234", invitationID: "inv-00001", assignmentID: "assign-0001", addressID: "addr-"+"1".repeat(32), orderID: "order-"+"1".repeat(32), relation: "DIRECT", mode: "CUSTOMER_PICKUP", stage: "CREATED", actorId: "captain-a", captainActorId: "captain-a", eventId: "captain-standing-2", id: "00000000-0000-0000-0000-000000000001" };
  let ownerCalls = 0;
  let identityCalls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).startsWith(identity)) { identityCalls++; assert.fail("invalid request reached Identity"); }
    ownerCalls++;
    return json({ replay: true });
  });
  assert.deepEqual(Object.keys(dshBrowserRequestShapes), Object.keys(dshBrowserGrantRoles));
  for (const [name, shape] of Object.entries(dshBrowserRequestShapes)) {
    const { method, path } = dshOperations[name];
    const route = path.replace(/\{([^}]+)\}/g, (_, key) => {
      assert.ok(Object.hasOwn(selectors, key), key);
      return key === "id" && name === "markOperatorCaptainInterestContacted" ? "1" : selectors[key];
    });
    const query = new URLSearchParams(shape.requiredQuery.map(key => [key, key === "addressId" ? selectors.addressID : "1"]));
    const target = route + (query.size ? "?" + query : "");
    const body = shape.body ? {} : undefined;
    for (const [role, here] of Object.entries(origins)) {
      location.origin = here;
      const session = { actorId: role+"-boundary", role, familyId: "12345678-1234-4234-8234-123456789abc", sessionExpiresAt: new Date(Date.now()+60000).toISOString() };
      const { execute } = createBrowserDshAccess(identity, dsh, session, [role]);
      const raw = (url, payload) => browserOwnerRequest(dsh, url, grant, method, payload, undefined, 4096);
      const before = ownerCalls;
      if (!dshBrowserGrantRoles[name].includes(role)) {
        assert.throws(() => raw(target, body), { code: "DSH_ENDPOINT_UNSAFE" }, name);
        await errorCode(() => execute(new AbortController().signal, name, target, body, value => value), 0, "DSH_ENDPOINT_UNSAFE");
        assert.equal(ownerCalls, before);
        continue;
      }
      const unexpected = target + (query.size ? "&" : "?") + "actorId=foreign";
      for (const [invalid, payload] of [[unexpected, body], [target, shape.body ? undefined : {}], ...(query.size ? [[route, body]] : [])]) {
        assert.throws(() => raw(invalid, payload), { code: "DSH_ENDPOINT_UNSAFE" }, name);
        await errorCode(() => execute(new AbortController().signal, name, invalid, payload, value => value), 0, "DSH_ENDPOINT_UNSAFE");
      }
      assert.equal(ownerCalls, before);
      assert.deepEqual(await raw(target, body), { replay: true }, name);
      assert.equal(ownerCalls, before+1);
    }
  }
  assert.equal(identityCalls, 0);
});

test("stage target browser wire rejects wrong selectors and noncanonical versions", async t => {
  const dsh = "http://dsh.bthwani.localhost:3212", grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable:true, value:{origin:"http://localhost:13000"} });
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  const calls=[];
  t.mock.method(globalThis,"fetch",async url=>{calls.push(String(url));return json({});});
  const path="/v1/operators/order-stage-targets/CUSTOMER_PICKUP/READY_FOR_PICKUP";
  const read=p=>browserOwnerRequest(dsh,p,grant,"GET",undefined,undefined,4096);
  for(const invalid of [path+"?version=0",path+"?version=01",path+"?version=1.0",path+"?version=9007199254740992",
    path+"?version=1&version=2",path+"?%76ersion=1",path.replace("READY_FOR_PICKUP","READY_FOR_DISPATCH"),
    path.replace("CUSTOMER_PICKUP","INVALID")]){
    assert.throws(()=>read(invalid),{code:"DSH_ENDPOINT_UNSAFE"});
  }
  assert.equal(calls.length,0);
  await read(path+"?version=3");
  assert.deepEqual(calls,[dsh+path+"?version=3"]);
});

test("notification query and selector scope reject aliases, duplicates and captain order readiness before transport", async t => {
  const dsh = "http://dsh.bthwani.localhost:3212", grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const location = { origin: "http://customer.bthwani.localhost:8081" };
  Object.defineProperty(globalThis, "location", { configurable: true, value: location });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const calls = [];
  t.mock.method(globalThis,"fetch", async url => { calls.push(String(url)); return json({}); });
  const route = "/v1/actors/me/notifications";
  const read = p => browserOwnerRequest(dsh, p, grant, "GET", undefined, undefined, 4096);
  for (const suffix of ["?actorId=foreign","?after=captain-standing-1","?after=captain-standing-2&after=captain-standing-3","?%61fter=captain-standing-2","?includeOrderReadiness=0","?includeOrderReadiness=1&","?after=captain-standing-9223372036854775808"]) {
    assert.throws(() => read(route+suffix), {code:"DSH_ENDPOINT_UNSAFE"});
  }
  const order = "order-ready-"+"1".repeat(32);
  await read(route+"?after="+order+"&includeOrderReadiness=1");
  location.origin = "http://captain.bthwani.localhost:8083";
  assert.throws(() => read(route+"?includeOrderReadiness=1"), {code:"DSH_ENDPOINT_UNSAFE"});
  assert.throws(() => read(route+"?after="+order), {code:"DSH_ENDPOINT_UNSAFE"});
  assert.throws(() => browserOwnerRequest(dsh, route+"/"+order+"/read",grant,"POST",undefined,undefined,4096), {code:"DSH_ENDPOINT_UNSAFE"});
  await read(route+"?after=captain-standing-2");
  assert.equal(calls.length,2);
});

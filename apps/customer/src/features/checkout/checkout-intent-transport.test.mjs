import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError, isDshOperationId } from "@bthwani/dsh";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-operations.ts";
import { listCheckoutIntents, readCheckoutIntent, recordCheckoutIntent } from "./checkout-intent-transport.web.ts";

const actor = "customer-a", store = "store-a", operation = "intent-operation";
const input = { expectedCartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP" };
const receipt = { checkoutId: "checkout-0123456789abcdef0123456789abcdef", operationId: operation, actorId: actor,
  storeId: store, cartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP", status: "INTENT_RECORDED" };
const signal = () => new AbortController().signal;
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

test("core retains submitted selection and never invents operation identity", async () => {
  const command = { ...input };
  const expiresAt = Date.now() + 30000;
  const api = createCheckoutIntentTransport(async (a, s, op, submitted, _signal, dispatch) => {
    assert.deepEqual([a, s, op, submitted], [actor, store, operation, input]);
    assert.equal(Object.isFrozen(submitted), true);
    command.expectedCartVersion = 5;
    dispatch();
    return { outcome: { kind: "recorded", receipt }, expiresAt };
  });
  assert.deepEqual(await api.recordCheckoutIntent(actor, store, operation, command, signal()), { kind: "recorded", receipt, expiresAt });
  const invalid = createCheckoutIntentTransport(async () => assert.fail("invalid input dispatched"));
  for (const op of ["short", "invalid/operation", "a".repeat(129), null]) {
    assert.deepEqual(await invalid.readCheckoutIntent(actor, store, op, signal()), { kind: "unavailable" });
  }
  for (const [a, s, data] of [["", store, input], [actor, "bad/store", input], [actor, store, { ...input, totalYer: 1 }]]) {
    assert.deepEqual(await invalid.recordCheckoutIntent(a, s, operation, data, signal()), { kind: "unavailable" });
  }
  assert.deepEqual(await invalid.readCheckoutIntent(actor, store, operation, AbortSignal.abort()), { kind: "unavailable" });
});

test("write loss after dispatch, late results, and wrong receipt remain uncertain", async () => {
  for (const outcome of [{ kind: "signed-out" }, { kind: "unavailable" },
    { outcome: { kind: "recorded", receipt: { ...receipt, actorId: "other" } }, expiresAt: Date.now() + 30000 },
    { outcome: { kind: "recorded", receipt }, expiresAt: Date.now() - 1 },
    { outcome: { kind: "recorded", receipt }, expiresAt: NaN },
    { outcome: { kind: "not-found" }, expiresAt: Date.now() + 30000 },
    { outcome: { kind: "unavailable" }, expiresAt: Date.now() + 30000 }]) {
    const api = createCheckoutIntentTransport(async (_a, _s, _op, _input, _signal, dispatch) => { dispatch(); return outcome; });
    assert.deepEqual(await api.recordCheckoutIntent(actor, store, operation, input, signal()), { kind: "unknown" });
  }
  const controller = new AbortController();
  let finish;
  const api = createCheckoutIntentTransport(async (_a, _s, _op, _input, _signal, dispatch) => {
    dispatch();
    return new Promise(resolve => { finish = resolve; });
  });
  const pending = api.recordCheckoutIntent(actor, store, operation, input, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { kind: "unknown" });
  finish({ outcome: { kind: "recorded", receipt }, expiresAt: Date.now() + 30000 });
  const before = createCheckoutIntentTransport(async () => { throw Error("offline"); });
  assert.deepEqual(await before.recordCheckoutIntent(actor, store, operation, input, signal()), { kind: "unavailable" });
});

test("contracted submission conflicts preserve their code and readback never admits them", async () => {
  const expiresAt = Date.now() + 30000;
  for (const [status, code, kind] of [[409, "CHECKOUT_INTENT_CONFLICT", "conflict"], [404, "CHECKOUT_INTENT_NOT_FOUND", "not-found"],
    [409, "UNRECOGNIZED_CONFLICT", "unavailable"], [503, "OPERATION_RESULT_UNKNOWN", "unavailable"]]) {
    assert.deepEqual(intentFailure(new DshPublicError(status, code)), { kind });
  }
  for (const code of ["CART_VERSION_CONFLICT", "CART_EMPTY_OR_TOO_LARGE", "CART_LINE_UNAVAILABLE",
    "MERCHANDISE_AMOUNT_OUT_OF_RANGE", "SALES_CHANNEL_NOT_ELIGIBLE", "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE",
    "ADDRESS_VERSION_CONFLICT", "ADDRESS_UNSERVICEABLE"]) {
    const outcome = { kind: "selection-conflict", code };
    assert.deepEqual(intentFailure(new DshPublicError(409, code)), outcome);
    assert.deepEqual(intentFailure(new DshPublicError(503, code)), { kind: "unavailable" });
    const transport = createCheckoutIntentTransport(async (_a, _s, _op, data, _signal, dispatch) => {
      if (data) dispatch();
      return { outcome, expiresAt };
    });
    assert.deepEqual(await transport.recordCheckoutIntent(actor, store, operation, input, signal()), { ...outcome, expiresAt });
    assert.deepEqual(await transport.readCheckoutIntent(actor, store, operation, signal()), { kind: "unavailable" });
  }
  assert.deepEqual(intentFailure(Error("network")), { kind: "unavailable" });
  const api = createCheckoutIntentTransport(async (_a, _s, _op, data, _signal, dispatch) => {
    if (data) dispatch();
    return { outcome: { kind: data ? "conflict" : "not-found" }, expiresAt };
  });
  assert.deepEqual(await api.recordCheckoutIntent(actor, store, operation, input, signal()), { kind: "conflict", expiresAt });
  assert.deepEqual(await api.readCheckoutIntent(actor, store, operation, signal()), { kind: "not-found", expiresAt });
  const denied = createCheckoutIntentTransport(async () => ({ kind: "signed-out" }));
  assert.deepEqual(await denied.readCheckoutIntent(actor, store, operation, signal()), { kind: "signed-out" });
});

function directIntentFixture(t, expiresAt, ownerReply) {
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => location ? Object.defineProperty(globalThis, "location", location) : Reflect.deleteProperty(globalThis, "location"));
  const familyId = "11111111-1111-4111-a111-111111111111";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const identity = "http://identity.bthwani.localhost:3211/v1/browser/sessions/";
  const dsh = "http://dsh.bthwani.localhost:3212/v1/carts/" + store + "/checkout-intents";
  const state = { enabled: true, actorId: actor, calls: 0, observations: 0, narrowedExpiry: undefined, swapAfter: false, lastOperation: undefined };
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    if (url === identity + "current") {
      state.observations++;
      return json({ enabled: state.enabled, renewalRequired: false, familyId: state.enabled ? familyId : null,
        session: state.enabled ? { actorId: state.swapAfter && state.calls > 0 ? "customer-b" : state.actorId,
          role: "customer", sessionExpiresAt: new Date(state.observations % 3 === 0 ? state.narrowedExpiry ?? expiresAt : expiresAt).toISOString() } : null });
    }
    if (url === identity + "owner-grant") {
      assert.equal(new Headers(init.headers).get("X-Session-Context"), "customer:" + actor + ":" + familyId);
      state.lastOperation = new Headers(init.headers).get("X-Bthwani-Owner-Operation");
      return json({ grant, expiresAt: new Date(Math.min(expiresAt, Date.now() + 15000)).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + grant);
    state.calls++;
    return ownerReply(url, init, dsh, state);
  });
  return { state, familyId };
}

test("direct browser uses the initiating family before and after original POST and GET", async t => {
  const expiresAt = Date.now() + 30000;
  let response = () => json(receipt);
  const { state, familyId } = directIntentFixture(t, expiresAt, (url, init, dsh, state) => {
    assert.equal(url, dsh + "/" + operation);
    assert.equal(state.lastOperation, init.method === "POST" ? "recordCurrentCustomerCheckoutIntent" : "readCurrentCustomerCheckoutIntent");
    if (init.method === "POST") assert.deepEqual(JSON.parse(init.body), input);
    else { assert.equal(init.method, "GET"); assert.equal(init.body, undefined); }
    return response();
  });
  const write = () => recordCheckoutIntent(actor, store, operation, input, signal(), familyId);
  const read = () => readCheckoutIntent(actor, store, operation, signal(), familyId);
  assert.deepEqual(await write(), { kind: "recorded", receipt, expiresAt });
  assert.deepEqual(await read(), { kind: "recorded", receipt, expiresAt });
  state.narrowedExpiry = expiresAt - 10000;
  response = () => json({ error: "CHECKOUT_INTENT_NOT_FOUND" }, 404);
  assert.deepEqual(await read(), { kind: "not-found", expiresAt: state.narrowedExpiry });
  response = () => json({ error: "CHECKOUT_INTENT_CONFLICT" }, 409);
  assert.deepEqual(await write(), { kind: "conflict", expiresAt: state.narrowedExpiry });
  response = () => json({ error: "CART_VERSION_CONFLICT" }, 409);
  assert.deepEqual(await write(), { kind: "selection-conflict", code: "CART_VERSION_CONFLICT", expiresAt: state.narrowedExpiry });
  assert.equal(state.observations, 15, "each settled refusal preserves the original expiry without another Identity read");
  state.narrowedExpiry = undefined;
  for (const next of [() => json({ error: "OPERATION_RESULT_UNKNOWN" }, 503),
    () => json({ ...receipt, cartVersion: 5 }), () => json({ ...receipt, operationId: "other-operation" }),
    () => Response.json(receipt), () => json({ error: "CHECKOUT_INTENT_CONFLICT", extra: true }, 409),
    () => { throw Error("lost response"); }]) {
    response = next;
    assert.deepEqual(await write(), { kind: "unknown" });
  }
  response = () => json({ error: "CART_VERSION_CONFLICT" }, 409);
  state.calls = 0; state.swapAfter = true;
  assert.deepEqual(await write(), { kind: "unknown" });
  state.calls = 0;
  assert.deepEqual(await read(), { kind: "signed-out" });
  state.swapAfter = false; state.actorId = "customer-b";
  assert.deepEqual(await write(), { kind: "signed-out" });
  state.enabled = false;
  assert.deepEqual(await write(), { kind: "unavailable" });
});

test("capture rejects accessor input without invoking it", async () => {
  const api = createCheckoutIntentTransport(async () => assert.fail("accessor dispatched"));
  const command = { ...input };
  Object.defineProperty(command, "expectedCartVersion", { enumerable: true, get: () => assert.fail("accessor executed") });
  assert.deepEqual(await api.recordCheckoutIntent(actor, store, operation, command, signal()), { kind: "unavailable" });
});

test("monotonic cutoff prevents dispatch or admission after delayed timers", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const late = createCheckoutIntentTransport(async (_a, _s, _op, _data, _lifetime, dispatch) => {
    now += 12001;
    dispatch();
    assert.fail("late dispatch admitted");
  });
  assert.deepEqual(await late.recordCheckoutIntent(actor, store, operation, input, signal()), { kind: "unavailable" });
  const accepted = createCheckoutIntentTransport(async (_a, _s, _op, _data, _lifetime, dispatch) => {
    dispatch();
    now += 12001;
    return { outcome: { kind: "recorded", receipt }, expiresAt: Date.now() + 30000 };
  });
  assert.deepEqual(await accepted.recordCheckoutIntent(actor, store, operation, input, signal()), { kind: "unknown" });
});

test("directory scope and exact receipt are separate read-only outcomes", async () => {
  const expiresAt = Date.now() + 30000;
  const page = { actorId: actor, storeId: store, intents: [receipt] };
  const api = createCheckoutIntentTransport(async (a, s, op, data, _signal, _dispatch, directory) => {
    assert.deepEqual([a, s, op, data, directory], [actor, store, "", undefined, { after: undefined }]);
    return { outcome: { kind: "directory", page }, expiresAt };
  });
  assert.deepEqual(await api.listCheckoutIntents(actor, store, undefined, signal()), { kind: "directory", page, expiresAt });
  const invalid = createCheckoutIntentTransport(async () => assert.fail("invalid directory dispatched"));
  for (const cursor of ["short", "invalid/cursor", null]) {
    assert.deepEqual(await invalid.listCheckoutIntents(actor, store, cursor, signal()), { kind: "unavailable" });
  }
  for (const outcome of [{ kind: "recorded", receipt }, { kind: "not-found" },
    { kind: "directory", page: { ...page, storeId: "other" } }]) {
    const mismatch = createCheckoutIntentTransport(async () => ({ outcome, expiresAt }));
    assert.deepEqual(await mismatch.listCheckoutIntents(actor, store, undefined, signal()), { kind: "unavailable" });
  }
  const denied = createCheckoutIntentTransport(async () => ({ kind: "signed-out" }));
  assert.deepEqual(await denied.listCheckoutIntents(actor, store, undefined, signal()), { kind: "signed-out" });
  const controller = new AbortController();
  let complete;
  const delayed = createCheckoutIntentTransport(async () => new Promise(resolve => { complete = resolve; }));
  const pending = delayed.listCheckoutIntents(actor, store, undefined, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { kind: "unavailable" });
  complete({ outcome: { kind: "directory", page }, expiresAt });
});
test("direct directory reads verified family and exact Store before and after", async t => {
  const expiresAt = Date.now() + 30000;
  const page = { actorId: actor, storeId: store, intents: [] };
  let response = () => json(page);
  const { state, familyId } = directIntentFixture(t, expiresAt, (url, init, dsh, state) => {
    assert.equal(url, dsh + "?after=" + operation);
    assert.equal(state.lastOperation, "listCurrentCustomerCheckoutIntents");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    return response();
  });
  const read = () => listCheckoutIntents(actor, store, operation, signal(), familyId);
  assert.deepEqual(await read(), { kind: "directory", page, expiresAt });
  response = () => json({ ...page, actorId: "other" });
  assert.deepEqual(await read(), { kind: "unavailable" });
  response = () => json(page);
  state.calls = 0; state.swapAfter = true;
  assert.deepEqual(await read(), { kind: "signed-out" });
});

test("direct directory refuses a different session family before requesting a grant", async t => {
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  const navigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name, _options, run) => run() } } });
  t.after(() => {
    if (location) Object.defineProperty(globalThis, "location", location);
    else delete globalThis.location;
    if (navigator) Object.defineProperty(globalThis, "navigator", navigator);
    else delete globalThis.navigator;
  });
  const originalFamily = "11111111-1111-4111-a111-111111111111";
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).pathname, "/v1/browser/sessions/current");
    assert.equal(init.method, "GET");
    checks++;
    return json({ enabled: true, renewalRequired: false,
      familyId: "22222222-2222-4222-a222-222222222222",
      session: { actorId: actor, role: "customer", sessionExpiresAt: new Date(Date.now() + 30000).toISOString() } });
  });
  assert.deepEqual(await listCheckoutIntents(actor, store, undefined, signal(), originalFamily), { kind: "signed-out" });
  assert.equal(checks, 1);
});


test("direct checkout exact read and write require the initiating family before dispatch", async t => {
  const originalFamily = "11111111-1111-4111-a111-111111111111";
  const replacementFamily = "22222222-2222-4222-a222-222222222222";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  let familyId = originalFamily;
  let replaceAfter = false;
  const calls = [], operations = [];
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") return json({ enabled: true, renewalRequired: false, familyId,
      session: { actorId: actor, role: "customer", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() } });
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"], "customer:" + actor + ":" + originalFamily);
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.ok(url.startsWith(dsh + "/v1/"));
    assert.equal(init.credentials, "omit");
    calls.push(init.method);
    if (replaceAfter) familyId = replacementFamily;
    return json(receipt);
  });
  assert.deepEqual(await readCheckoutIntent(actor, store, operation, signal()), { kind: "signed-out" });
  assert.deepEqual(await recordCheckoutIntent(actor, store, operation, input, signal(), replacementFamily), { kind: "signed-out" });
  assert.equal(calls.length, 0);
  assert.equal((await readCheckoutIntent(actor, store, operation, signal(), originalFamily)).kind, "recorded");
  assert.equal((await recordCheckoutIntent(actor, store, operation, input, signal(), originalFamily)).kind, "recorded");
  assert.deepEqual(operations, ["readCurrentCustomerCheckoutIntent", "recordCurrentCustomerCheckoutIntent"]);
  replaceAfter = true;
  assert.deepEqual(await recordCheckoutIntent(actor, store, operation, input, signal(), originalFamily), { kind: "unknown" });
  const count = calls.length;
  assert.deepEqual(await readCheckoutIntent(actor, store, operation, signal(), originalFamily), { kind: "signed-out" });
  assert.equal(calls.length, count);
});

test("stale intent directory and exact operations do not renew a replacement family", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  const family = "11111111-1111-4111-a111-111111111111";
  const replacement = "22222222-2222-4222-a222-222222222222";
  const principal = { actorId: actor, role: "customer", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const identity = "http://identity.bthwani.localhost:3211/v1/browser/sessions/";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.method]);
    return json({ enabled: true, renewalRequired: url === identity + "current", familyId: replacement, session: principal });
  });
  for (const read of [
    () => listCheckoutIntents(actor, store, undefined, signal(), family),
    () => readCheckoutIntent(actor, store, operation, signal(), family),
    () => recordCheckoutIntent(actor, store, operation, input, signal(), family),
  ]) {
    calls.length = 0;
    assert.deepEqual(await read(), { kind: "signed-out" });
    assert.deepEqual(calls, [[identity + "current", "GET"]]);
  }
});

test("intent record, read and pagination admit the exact owner operation identity domain", async () => {
  const values = ["a".repeat(7), "a".repeat(8), "A._-1234", "a".repeat(128), "a".repeat(129), "valid-id\n", "a/bcdefg", "عمليات-1234", null, {}];
  for (const value of values) {
    let calls = 0;
    const transport = createCheckoutIntentTransport(async () => { calls++; return { kind: "unavailable" }; });
    await transport.recordCheckoutIntent(actor, store, value, input, signal());
    await transport.readCheckoutIntent(actor, store, value, signal());
    await transport.listCheckoutIntents(actor, store, value, signal());
    assert.equal(calls, isDshOperationId(value) ? 3 : 0, String(value));
  }
});

test("intent lifetime aborts its actual exchange at elapsed cutoff and never restores expired evidence", async t => {
  const start=Date.now();
  let wall=start, mono=100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>mono);
  let observed;
  const late=createCheckoutIntentTransport(async (_a,_s,_op,_data,lifetime,dispatch)=>{
    observed=lifetime;
    mono+=12001;
    dispatch();
    assert.fail("late dispatch");
  });
  assert.deepEqual(await late.recordCheckoutIntent(actor,store,operation,input,signal()),{kind:"unavailable"});
  assert.equal(observed.aborted,true);
  const expired=createCheckoutIntentTransport(async (_a,_s,_op,_data,_lifetime,dispatch)=>{
    dispatch(); wall=start-10000; mono+=1000;
    return {outcome:{kind:"recorded",receipt},expiresAt:start+500};
  });
  wall=start; mono=20000;
  assert.deepEqual(await expired.recordCheckoutIntent(actor,store,operation,input,signal()),{kind:"unknown"});
});

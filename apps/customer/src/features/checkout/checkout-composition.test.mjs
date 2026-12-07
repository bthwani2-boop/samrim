import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { isDshOperationId } from "@bthwani/dsh";
import { createCompositionExchange } from "./checkout-composition-operation.ts";
import { createCheckoutCompositionRecovery } from "./checkout-composition-recovery.ts";
import { exchangeCheckoutComposition } from "./checkout-composition-transport.web.ts";

const actor = "customer-a";
const original = "00000000-0000-4000-8000-000000000001";
const next = "00000000-0000-4000-8000-000000000002";
const selected = [{ storeId: "store-a", operationId: "original-child-a" }, { storeId: "store-b", operationId: "original-child-b" }];
const changed = [selected[0], { storeId: "store-c", operationId: "original-child-c" }];
const expires = () => Date.now() + 10000;
const receipt = (selected, operationId = original, actorId = actor) => ({
  parentCheckoutId: "multi-checkout-00000000000000000000000000000001", actorId, operationId, status: "COMPOSITION_RECORDED",
  children: selected.map((child, i) => ({ ...child, actorId, checkoutId: `checkout-${String(i).padStart(32, "0")}`, cartVersion: 1,
    salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP", status: "INTENT_RECORDED" })),
});

function memory() {
  const records = new Map();
  const operations = [original, next];
  const port = {
    read: async key => records.get(key) ?? null,
    write: async (key, value) => { records.set(key, value); },
    lock: async (_key, _signal, action) => action(),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID: () => operations.shift(),
  };
  return { port, records, operations };
}

test("lost create response is recovered from the original ID after reopening and only settled attempts allow a new ID", async () => {
  const { port, records, operations } = memory();
  const calls = [];
  const owner = async (subject, operation, selection) => {
    calls.push([subject, operation, selection]);
    if (selection) {
      assert.equal(JSON.parse([...records.values()][0]).operationId, operation);
      return { kind: "unknown" };
    }
    return { kind: "recorded", receipt: receipt(selected, operation), expiresAt: expires() };
  };
  const signal = new AbortController().signal;
  const first = createCheckoutCompositionRecovery(port, owner);
  assert.deepEqual(await first(actor, selected, signal), { kind: "unknown" });
  assert.deepEqual(calls, [[actor, original, selected]]);
  assert.deepEqual(Object.keys(JSON.parse([...records.values()][0])).sort(), ["fingerprint", "operationId"]);
  const reopened = createCheckoutCompositionRecovery(port, owner);
  assert.deepEqual(await reopened(actor, changed, signal), { kind: "selection-changed" });
  assert.equal(calls.length, 1);
  assert.equal((await reopened(actor, undefined, signal)).kind, "recorded");
  assert.deepEqual(calls[1], [actor, original, undefined]);
  assert.equal((await reopened(actor, [...selected].reverse(), signal)).kind, "recorded");
  assert.deepEqual(calls[2], [actor, original, undefined]);
  assert.equal((await reopened(actor, changed, signal)).kind, "unknown");
  assert.deepEqual(calls[3], [actor, original, undefined]);
  assert.deepEqual(calls[4], [actor, next, changed]);
  assert.equal(operations.length, 0);
  assert.deepEqual(await reopened("customer-b", undefined, signal), { kind: "no-attempt" });
});

test("an owner miss retries only the original selection and a mismatching receipt leaves recovery pending", async () => {
  const { port } = memory();
  const calls = [];
  const signal = new AbortController().signal;
  let proof = { kind: "not-found", expiresAt: expires() };
  const recover = createCheckoutCompositionRecovery(port, async (_actor, operation, payload) => {
    calls.push([operation, payload]);
    return payload ? { kind: "unknown" } : proof;
  });
  await recover(actor, selected, signal);
  assert.equal((await recover(actor, undefined, signal)).kind, "not-found");
  assert.equal((await recover(actor, [...selected].reverse(), signal)).kind, "unknown");
  assert.deepEqual(calls, [[original, selected], [original, undefined], [original, undefined], [original, selected]]);
  proof = { kind: "recorded", receipt: receipt(changed), expiresAt: expires() };
  assert.deepEqual(await recover(actor, undefined, signal), { kind: "unavailable" });
  assert.deepEqual(await recover(actor, changed, signal), { kind: "selection-changed" });
});

test("a verified recovery stays visible when local settlement fails", async () => {
  const { port, records, operations } = memory();
  const write = port.write;
  port.write = async (key, value) => {
    if (JSON.parse(value).settled) throw new Error("Storage unavailable");
    await write(key, value);
  };
  const confirmed = { kind: "recorded", receipt: receipt(selected), expiresAt: expires() };
  const signal = new AbortController().signal;
  const recover = createCheckoutCompositionRecovery(port, async (_actor, operation, selection) => {
    assert.equal(operation, original);
    return selection ? { kind: "unknown" } : confirmed;
  });

  assert.equal((await recover(actor, selected, signal)).kind, "unknown");
  const pending = [...records.values()][0];
  assert.deepEqual(await recover(actor, undefined, signal), confirmed);
  assert.equal([...records.values()][0], pending);
  assert.deepEqual(await recover(actor, changed, signal), { kind: "selection-changed" });
  assert.deepEqual(operations, [next]);
});

test("composition transport suppresses late results and rejects a different Store selection", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const exchange = createCompositionExchange((_actor, _operation, _children, _signal, dispatch) => { dispatch(); return pending; });
  const late = exchange(actor, original, selected, controller.signal);
  controller.abort();
  assert.deepEqual(await late, { kind: "unknown" });
  release({ outcome: { kind: "recorded", receipt: receipt(selected) }, expiresAt: expires() });
  const mismatch = createCompositionExchange(async (_actor, _operation, _children, _signal, dispatch) => {
    dispatch();
    return { outcome: { kind: "recorded", receipt: receipt(changed) }, expiresAt: expires() };
  });
  assert.deepEqual(await mismatch(actor, original, selected, new AbortController().signal), { kind: "unknown" });
});

test("direct web sends the exact owner operation and keeps a posted result unknown if the verified actor changes", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const family = "12345678-1234-4234-8234-123456789abc";
  const identity = "http://identity.bthwani.localhost:3211/v1/browser/sessions/";
  const owner = "http://dsh.bthwani.localhost:3212/v1/customers/me/multi-store-checkouts/" + original;
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const sessionExpiry = Date.now() + 60000;
  let allowAfter = true, switched = false, operation;
  const ownerCalls = [];
  const json = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "current") return json({ enabled: true, renewalRequired: false, familyId: family,
      session: { actorId: switched ? "customer-b" : actor, role: "customer", sessionExpiresAt: new Date(sessionExpiry).toISOString() } });
    if (url === identity + "owner-grant") {
      const headers = new Headers(init.headers);
      assert.equal(headers.get("X-Session-Context"), "customer:" + actor + ":" + family);
      operation = headers.get("X-Bthwani-Owner-Operation");
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(url, owner);
    assert.equal(init.credentials, "omit");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + grant);
    assert.equal(operation, init.method === "POST" ? "recordCurrentCustomerCheckoutComposition" : "readCurrentCustomerCheckoutComposition");
    ownerCalls.push([init.method, init.body ? JSON.parse(init.body) : undefined]);
    switched = !allowAfter;
    return json(receipt(selected));
  });
  const signal = new AbortController().signal;
  assert.equal((await exchangeCheckoutComposition(actor, original, [...selected].reverse(), signal, family)).kind, "recorded");
  assert.equal((await exchangeCheckoutComposition(actor, original, undefined, signal, family)).kind, "recorded");
  allowAfter = false;
  assert.deepEqual(await exchangeCheckoutComposition(actor, original, selected, signal, family), { kind: "unknown" });
  assert.deepEqual(ownerCalls, [["POST", { children: selected }], ["GET", undefined], ["POST", { children: selected }]]);
});

test("composition abort returns unknown after dispatch and never settles a late response", async () => {
  const { port, records } = memory();
  let release, entered;
  const dispatched = new Promise(resolve => { entered = resolve; });
  const controller = new AbortController();
  const recover = createCheckoutCompositionRecovery(port, async () => {
    entered();
    return new Promise(resolve => { release = resolve; });
  });
  const first = recover(actor, selected, controller.signal);
  await dispatched;
  controller.abort();
  const result = await Promise.race([first, new Promise(resolve => setImmediate(() => resolve("still-pending")))]);
  try { assert.deepEqual(result, { kind: "unknown" }); }
  finally { release({ kind: "recorded", receipt: receipt(selected), expiresAt: expires() }); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse([...records.values()][0]).settled, undefined);
});
test("expired composition readback cannot settle the attempt or authorize another write", async () => {
  const { port, records, operations } = memory();
  let writes = 0;
  let proof = { kind: "not-found", expiresAt: Date.now() - 1 };
  const recover = createCheckoutCompositionRecovery(port, async (_actor, _operation, selection) => {
    if (selection) { writes++; return { kind: "unknown" }; }
    return proof;
  });
  const signal = new AbortController().signal;
  assert.equal((await recover(actor, selected, signal)).kind, "unknown");
  assert.deepEqual(await recover(actor, selected, signal), { kind: "unavailable" });
  proof = { kind: "recorded", receipt: receipt(selected), expiresAt: Date.now() - 1 };
  assert.deepEqual(await recover(actor, undefined, signal), { kind: "unavailable" });
  assert.equal(JSON.parse([...records.values()][0]).settled, undefined);
  assert.deepEqual(await recover(actor, changed, signal), { kind: "selection-changed" });
  assert.equal(writes, 1);
  assert.deepEqual(operations, [next]);
});
test("a nonterminal owner conflict cannot abandon the original operation", async () => {
  const { port, records, operations } = memory();
  const calls = [];
  const recover = createCheckoutCompositionRecovery(port, async (_actor, operation, selection) => {
    calls.push([operation, selection]);
    return selection ? { kind: "conflict", expiresAt: expires() } : { kind: "not-found", expiresAt: expires() };
  });
  const signal = new AbortController().signal;
  assert.equal((await recover(actor, selected, signal)).kind, "conflict");
  assert.equal(JSON.parse([...records.values()][0]).settled, undefined);
  assert.deepEqual(await recover(actor, changed, signal), { kind: "selection-changed" });
  assert.deepEqual(operations, [next]);
  assert.deepEqual(calls, [[original, selected]]);
  assert.equal((await recover(actor, selected, signal)).kind, "conflict");
  assert.deepEqual(calls.slice(1), [[original, undefined], [original, selected]]);
});

test("a historical settlement marker without owner proof never replaces the old generation", async () => {
  const { port, records, operations } = memory();
  const calls = [];
  let proof = { kind: "not-found", expiresAt: expires() };
  const recover = createCheckoutCompositionRecovery(port, async (_actor, operation, selection) => {
    calls.push([operation, selection]);
    return selection ? { kind: "unknown" } : proof;
  });
  const signal = new AbortController().signal;
  await recover(actor, selected, signal);
  const [key, raw] = [...records.entries()][0];
  const old = JSON.stringify({ ...JSON.parse(raw), settled: true });
  records.set(key, old);
  assert.deepEqual(await recover(actor, changed, signal), { kind: "selection-changed" });
  assert.deepEqual(operations, [next]);
  assert.equal(records.get(key), old);
  proof = { kind: "recorded", receipt: receipt(changed), expiresAt: expires() };
  assert.equal((await recover(actor, changed, signal)).kind, "unavailable");
  assert.deepEqual(operations, [next]);
  proof = { kind: "recorded", receipt: receipt(selected), expiresAt: expires() };
  assert.equal((await recover(actor, changed, signal)).kind, "unknown");
  assert.deepEqual(calls, [[original, selected], [original, undefined], [original, undefined], [original, undefined], [next, changed]]);
});
test("only a valid recorded response can persist settlement, including actor and operation binding", async () => {
  for (const [proof, expected] of [
    [receipt(selected), "recorded"],
    [receipt(changed), "unknown"],
    [receipt(selected, next), "unknown"],
    [receipt(selected, original, "customer-b"), "unknown"],
  ]) {
    const { port, records, operations } = memory();
    const recover = createCheckoutCompositionRecovery(port, async () => ({ kind: "recorded", receipt: proof, expiresAt: expires() }));
    assert.equal((await recover(actor, selected, new AbortController().signal)).kind, expected);
    assert.equal(JSON.parse([...records.values()][0]).settled, expected === "recorded" ? true : undefined);
    assert.deepEqual(operations, [next]);
  }
});

test("a legacy marker cannot bypass owner unavailability or expiration", async () => {
  const { port, records, operations } = memory();
  let proof = { kind: "unavailable" };
  const recover = createCheckoutCompositionRecovery(port, async (_actor, _operation, selection) =>
    selection ? { kind: "unknown" } : proof);
  const signal = new AbortController().signal;
  await recover(actor, selected, signal);
  const [key, raw] = [...records.entries()][0];
  const old = JSON.stringify({ ...JSON.parse(raw), settled: true });
  records.set(key, old);
  assert.deepEqual(await recover(actor, changed, signal), { kind: "unavailable" });
  proof = { kind: "recorded", receipt: receipt(selected), expiresAt: Date.now() - 1 };
  assert.deepEqual(await recover(actor, changed, signal), { kind: "unavailable" });
  assert.equal(records.get(key), old);
  assert.deepEqual(operations, [next]);
});
test("direct composition uses one exact browser family and keeps replacement during record unknown", async t => {
  const identity = "http://identity.bthwani.localhost:3211/v1/browser/sessions/";
  const owner = "http://dsh.bthwani.localhost:3212/v1/customers/me/multi-store-checkouts/" + original;
  const family = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const principal = { actorId: actor, role: "customer", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() };
  const calls = [];
  let current = family, changeOnWrite = false, observations = 0, refusal = false;
  const shortened = Date.parse(principal.sessionExpiresAt) - 60000;
  const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(!url.startsWith("/api/"), "direct composition used an app relay");
    if (url === identity + "current") {
      observations++;
      return json({ enabled: true, renewalRequired: current === replacement, session: refusal && observations % 3 === 0 ? { ...principal, sessionExpiresAt: new Date(shortened).toISOString() } : principal, familyId: current });
    }
    if (url === identity + "owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actor + ":" + family);
      const op = init.headers["X-Bthwani-Owner-Operation"];
      assert.ok(["recordCurrentCustomerCheckoutComposition", "readCurrentCustomerCheckoutComposition"].includes(op));
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(url, owner);
    assert.equal(init.credentials, "omit");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + grant);
    calls.push(init.method);
    if (init.method === "POST") {
      assert.deepEqual(JSON.parse(init.body), { children: selected });
      if (changeOnWrite) current = replacement;
    }
    if (refusal) return init.method === "POST" ? json({ error: "CHECKOUT_COMPOSITION_CONFLICT" }, 409) : json({ error: "CHECKOUT_COMPOSITION_NOT_FOUND" }, 404);
    return json(receipt(selected));
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await exchangeCheckoutComposition(actor, original, selected, signal), { kind: "signed-out" });
  assert.equal((await exchangeCheckoutComposition(actor, original, selected, signal, family)).kind, "recorded");
  assert.equal((await exchangeCheckoutComposition(actor, original, undefined, signal, family)).kind, "recorded");
  assert.equal(observations, 6, "each receipt is settled only once by the SDK");
  refusal = true;
  assert.deepEqual(await exchangeCheckoutComposition(actor, original, undefined, signal, family), { kind: "not-found", expiresAt: shortened });
  assert.deepEqual(await exchangeCheckoutComposition(actor, original, selected, signal, family), { kind: "conflict", expiresAt: shortened });
  assert.equal(observations, 12);
  refusal = false;
  current = replacement;
  assert.deepEqual(await exchangeCheckoutComposition(actor, original, undefined, signal, family), { kind: "signed-out" });
  current = family; changeOnWrite = true;
  assert.deepEqual(await exchangeCheckoutComposition(actor, original, selected, signal, family), { kind: "unknown" });
  assert.deepEqual(calls, ["POST", "GET", "GET", "POST", "POST"]);
});

test("composition recovery carries the same family through readback and original-ID retry", async () => {
  const { port, records } = memory();
  const family = "12345678-1234-4234-8234-123456789abc";
  const calls = [];
  const recover = createCheckoutCompositionRecovery(port, async (_actor, operation, selection, _signal, expectedFamily) => {
    calls.push([operation, selection, expectedFamily]);
    return selection ? { kind: "unknown" } : { kind: "not-found", expiresAt: expires() };
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await recover(actor, selected, signal, family), { kind: "unknown" });
  assert.deepEqual(await recover(actor, selected, signal, family), { kind: "unknown" });
  assert.deepEqual(calls, [[original, selected, family], [original, undefined, family], [original, selected, family]]);
  assert.equal(JSON.parse([...records.values()][0]).operationId, original);
});

test("composition record and read admit the exact owner operation identity domain", async () => {
  const values = ["a".repeat(7), "a".repeat(8), "A._-1234", "a".repeat(128), "a".repeat(129), "valid-id\n", "a/bcdefg", "عمليات-1234", null, {}];
  for (const value of values) {
    let calls = 0;
    const exchange = createCompositionExchange(async () => { calls++; return { kind: "unavailable" }; });
    await exchange(actor, value, selected, new AbortController().signal);
    await exchange(actor, value, undefined, new AbortController().signal);
    assert.equal(calls, isDshOperationId(value) ? 2 : 0, String(value));
  }
});

test("composition lifetime aborts its actual exchange at elapsed cutoff and never restores expired evidence", async t => {
  const start=Date.now();
  let wall=start, mono=100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>mono);
  let observed;
  const late=createCompositionExchange(async (_a,_op,_children,lifetime,dispatch)=>{
    observed=lifetime;
    mono+=12001;
    dispatch();
    assert.fail("late dispatch");
  });
  assert.deepEqual(await late(actor,original,selected,new AbortController().signal),{kind:"unavailable"});
  assert.equal(observed.aborted,true);
  const expired=createCompositionExchange(async (_a,_op,_children,_lifetime,dispatch)=>{
    dispatch();wall=start-10000;mono+=1000;
    return {outcome:{kind:"recorded",receipt:receipt(selected)},expiresAt:start+500};
  });
  wall=start;mono=20000;
  assert.deepEqual(await expired(actor,original,selected,new AbortController().signal),{kind:"unknown"});
});

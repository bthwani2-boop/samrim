import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DshCartError, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { IdentityClientError, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readNativeCustomerAdmission, requireCustomerBrowserState } from "../access/customer-owner-session.ts";
import { createCartTransport } from "./cart-operations.ts";
import { createCartRecovery } from "./cart-recovery.ts";
import { cartRecoveryFixture } from "./cart-recovery-fixture.mjs";
import { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } from "./cart-transport.web.ts";

const actorId = "customer-cart-test";
const storeId = "store-a";
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const grant = Buffer.alloc(68, 7).toString("base64url");
const change = { operationId: "cart-test-0001", expectedVersion: 1, lines: [{ offerId: "offer-a", quantity: 2 }] };
const cart = { actorId, storeId, version: 1, lines: [{ offerId: "offer-a", variantId: "variant-a", name: "Test", quantity: 2, previewUnitYer: "550", previewAvailable: true }] };
const receipt = { cart: { ...cart, version: 2 }, replay: false };
const estimate = { actorId, storeId, cartVersion: 1, lines: [{ offerId: "offer-a", variantId: "variant-a", quantity: 2, unitYer: "550", lineTotalYer: "1100" }], merchandiseSubtotalYer: "1100", checkoutReady: false };
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() });
const signal = () => AbortSignal.timeout(5000);
const ownerReceipt = value => ({ value, expiresAt: Date.now() + 120000 });
const readPending = (port, actor = actorId, store = storeId) => createCartRecovery(port).read(actor, store, signal(), async pending => pending);
const unexpected = async () => assert.fail("unexpected owner exchange");
const nativeAdmission = read => (lifetime, expected, now) => {
  if (expected?.familyId !== undefined) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
  return readNativeCustomerAdmission(read, lifetime, expected?.actorId, now);
};
const browserAdmission = read => (lifetime, expected, now) => requireCustomerBrowserState(
  { configured: () => true, observe: read, renew: read }, lifetime, expected?.actorId, expected?.familyId, true, now);
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

function browser(t, nativeLocks) {
  const { port, storage } = cartRecoveryFixture();
  const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const locks = nativeLocks ?? { request: (key, options, run) => port.lock(key, options.signal, run) };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    navigator: { locks },
  } });
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => {
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow); else Reflect.deleteProperty(globalThis, "window");
    if (oldLocation) Object.defineProperty(globalThis, "location", oldLocation); else Reflect.deleteProperty(globalThis, "location");
    if (oldNavigator) Object.defineProperty(globalThis, "navigator", oldNavigator); else Reflect.deleteProperty(globalThis, "navigator");
  });
  const proof = session();
  let family = familyId;
  let mode = "valid";
  let activeOperation;
  let observations = 0;
  const shortened = Date.now() + 1000;
  const calls = [];
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === `${identityOrigin}/v1/browser/sessions/current`) {
      assert.equal(init.credentials, "include");
      assert.equal(init.headers.Authorization, undefined);
      observations++;
      return json({ enabled: true, renewalRequired: false, session: mode === "conflict" && observations === 3 ? { ...proof, sessionExpiresAt: new Date(shortened).toISOString() } : proof, familyId: family });
    }
    if (url === `${identityOrigin}/v1/browser/sessions/owner-grant`) {
      assert.equal(init.credentials, "include");
      assert.equal(init.headers["X-Session-Context"], `customer:${actorId}:${family}`);
      activeOperation = init.headers["X-Bthwani-Owner-Operation"];
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, `Bearer ${grant}`);
    assert.equal(init.redirect, "error");
    assert.ok(url.startsWith(`${dshOrigin}/v1/carts/${storeId}`), `unexpected URL ${url}`);
    calls.push([url, init.method, activeOperation]);
    let value;
    if (init.method === "PUT") {
      assert.equal(activeOperation, "replaceCurrentCustomerCart");
      assert.equal(url, `${dshOrigin}/v1/carts/${storeId}`);
      writes.push(JSON.parse(init.body));
      value = receipt;
    } else if (url.endsWith("/merchandise-estimate?expectedVersion=1")) {
      assert.equal(activeOperation, "estimateCurrentCustomerCartMerchandise");
      assert.equal(init.method, "GET");
      value = estimate;
    } else {
      assert.equal(activeOperation, "getCurrentCustomerCart");
      assert.equal(url, `${dshOrigin}/v1/carts/${storeId}`);
      assert.equal(init.method, "GET");
      value = cart;
    }
    if (mode === "conflict") return json({ error: "CART_VERSION_OR_OPERATION_CONFLICT" }, 409);
    if (mode === "lost") throw new Error("connection interrupted");
    if (mode === "foreign") return json({ ...value, actorId: "foreign" });
    if (mode === "denied") return json({ error: "UNAUTHORIZED" }, 401);
    if (mode === "replaced") family = replacement;
    return json(value);
  });
  return { calls, writes, proof, storage, observations: () => observations, mode: value => { mode = value; }, replaceFamily: () => { family = replacement; } };
}

test("direct browser cart, exact estimate and replacement use owner grants without an application relay", async t => {
  const state = browser(t);
  const view = await readVerifiedCart(storeId, signal());
  assert.equal(view.kind, "ready");
  assert.deepEqual(view.cart, cart);
  assert.equal(view.familyId, familyId);
  assert.ok(view.expiresAt > Date.now() && view.expiresAt <= Date.parse(state.proof.sessionExpiresAt));
  const quoted = await readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal(), view.familyId);
  assert.equal(quoted.kind, "ready");
  assert.deepEqual(quoted.estimate, estimate);
  const result = await replaceVerifiedCart(storeId, change, actorId, signal(), view.familyId);
  assert.deepEqual(result.cart, receipt.cart);
  assert.equal(result.replay, false);
  assert.deepEqual(state.writes, [change]);
  assert.equal(state.calls.length, 3);
  assert.equal(state.observations(), 9, "each operation consumes one original SDK settlement");
});

test("direct browser lost write retains exact operation, rejects another and replays only the original", async t => {
  const state = browser(t);
  assert.equal((await readVerifiedCart(storeId, signal())).familyId, familyId);
  state.mode("lost");
  await assert.rejects(replaceVerifiedCart(storeId, change, actorId, signal(), familyId), { code: "OPERATION_RESULT_UNKNOWN" });
  const key = "bthwani.customer.cart-attempt.v1." + createHash("sha256").update(JSON.stringify([actorId, storeId]), "utf8").digest("hex");
  assert.deepEqual([...state.storage], [[key, JSON.stringify(change)]]);
  state.mode("valid");
  assert.deepEqual((await readVerifiedCart(storeId, signal())).pending, change);
  await assert.rejects(replaceVerifiedCart(storeId, { ...change, operationId: "cart-test-0002" }, actorId, signal(), familyId), { code: "CART_PENDING_RECONCILIATION" });
  assert.deepEqual(state.writes, [change]);
  assert.deepEqual((await replaceVerifiedCart(storeId, change, actorId, signal(), familyId)).cart, receipt.cart);
  assert.equal((await readVerifiedCart(storeId, signal())).pending, undefined);
  assert.deepEqual(state.writes, [change, change]);
});

test("direct browser cart rejects missing locks and denied storage without dispatch or fallback", async t => {
  const state = browser(t);
  assert.equal((await readVerifiedCart(storeId, signal())).kind, "ready");
  const locks = navigator.locks;
  navigator.locks = undefined;
  try {
    await assert.rejects(replaceVerifiedCart(storeId, change, actorId, signal(), familyId), { code: "OWNER_UNAVAILABLE" });
    assert.equal(state.writes.length, 0);
    assert.equal(state.storage.size, 0);
  } finally { navigator.locks = locks; }
  const original = window.localStorage.setItem;
  window.localStorage.setItem = () => { throw Error("storage denied"); };
  try {
    await assert.rejects(replaceVerifiedCart(storeId, change, actorId, signal(), familyId), { code: "OWNER_UNAVAILABLE" });
    assert.equal(state.writes.length, 0);
    assert.equal(state.storage.size, 0);
  } finally { window.localStorage.setItem = original; }
  assert.deepEqual((await replaceVerifiedCart(storeId, change, actorId, signal(), familyId)).cart, receipt.cart);
  assert.deepEqual(state.writes, [change]);
});

test("direct browser cart uses native LockManager exclusion and cancels pending acquisition", async t => {
  const locks = navigator.locks;
  const state = browser(t, locks);
  const key = "bthwani.customer.cart-attempt.v1." + createHash("sha256").update(JSON.stringify([actorId, storeId]), "utf8").digest("hex");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const held = locks.request(key, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const controller = new AbortController();
  const pending = replaceVerifiedCart(storeId, change, actorId, controller.signal, familyId);
  const rejected = assert.rejects(pending, { code: "OWNER_UNAVAILABLE" });
  try {
    const deadline = Date.now() + 5000;
    while (!(await locks.query()).pending.some(lock => lock.name === key)) {
      if (Date.now() >= deadline) assert.fail("cart did not request the original key");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    controller.abort();
    await rejected;
    assert.equal((await locks.query()).held.some(lock => lock.name === key), true);
    assert.deepEqual(state.writes, []);
    assert.equal(state.storage.size, 0);
  } finally {
    controller.abort();
    release.resolve();
    await held;
    await rejected;
  }
  assert.deepEqual((await replaceVerifiedCart(storeId, change, actorId, signal(), familyId)).cart, receipt.cart);
  assert.deepEqual(state.writes, [change]);
});

test("foreign owner read and owner denial never publish a private cart; replaced family cannot dispatch follow-ups", async t => {
  const state = browser(t);
  const view = await readVerifiedCart(storeId, signal());
  assert.equal(view.kind, "ready");
  state.mode("foreign");
  assert.deepEqual(await readVerifiedCart(storeId, signal()), { kind: "unavailable" });
  state.mode("denied");
  assert.deepEqual(await readVerifiedCart(storeId, signal()), { kind: "unavailable" });
  state.mode("valid");
  state.replaceFamily();
  const count = state.calls.length;
  assert.deepEqual(await readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal(), view.familyId), { kind: "signed-out" });
  await assert.rejects(replaceVerifiedCart(storeId, change, actorId, signal(), view.familyId), { code: "UNAUTHORIZED" });
  assert.equal(state.calls.length, count);
});

test("replacement during a dispatched direct write is unknown and retains the pending command", async t => {
  const state = browser(t);
  assert.equal((await readVerifiedCart(storeId, signal())).familyId, familyId);
  state.mode("replaced");
  await assert.rejects(replaceVerifiedCart(storeId, change, actorId, signal(), familyId), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.deepEqual(state.writes, [change]);
  state.mode("valid");
  const fresh = await readVerifiedCart(storeId, signal());
  assert.equal(fresh.kind, "ready");
  assert.equal(fresh.familyId, replacement);
  assert.deepEqual(fresh.pending, change);
});

test("transport pre-dispatch failure releases a fresh operation and cancellation prevents late dispatch", async () => {
  const { port } = cartRecoveryFixture();
  const admit = nativeAdmission(async () => ({ enabled: true, session: session() }));
  const transport = createCartTransport({ admit, cart: unexpected, estimate: unexpected,
    replace: async () => { throw new DshCartError(503, "OWNER_UNAVAILABLE"); },
  }, port);
  await assert.rejects(transport.replaceVerifiedCart(storeId, change, actorId, signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(await readPending(port), undefined);
  const controller = new AbortController();
  let resume;
  let late;
  const waiting = new Promise(resolve => { resume = resolve; });
  const cancelled = createCartTransport({ admit, cart: unexpected, estimate: unexpected,
    replace: async (_store, _actor, _command, _signal, dispatch) => {
      controller.abort();
      await waiting;
      try { dispatch(); } catch (error) { late = error; }
      throw new Error("no owner call");
    },
  }, port);
  await assert.rejects(cancelled.replaceVerifiedCart(storeId, change, actorId, controller.signal));
  resume();
  assert.deepEqual(await readPending(port), change);
  assert.ok(late);
});

test("cart and estimate distinguish settled owner failure from Identity context loss", async () => {
  for (const kind of ["cart", "estimate"]) {
    for (const status of [401, 403, 503]) {
      for (const [error, expected] of [
        [new DshCartError(status, status === 401 ? "UNAUTHORIZED" : "FORBIDDEN"), "unavailable"],
        [new IdentityClientError(401, "UNAUTHORIZED"), "signed-out"],
        [new IdentityClientError(409, "SESSION_CONTEXT_CHANGED"), "signed-out"],
        [new IdentityClientError(503, "OWNER_UNAVAILABLE"), "unavailable"],
      ]) {
        const { port } = cartRecoveryFixture();
        let admissions = 0;
        const fail = async () => { throw error; };
        const transport = createCartTransport({ admit: nativeAdmission(async () => { admissions++; return { enabled: true, session: session() }; }),
          cart: fail, estimate: fail, replace: unexpected }, port);
        const result = kind === "cart" ? await transport.readVerifiedCart(storeId, signal()) : await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal());
        assert.deepEqual(result, { kind: expected });
        assert.equal(admissions, 1);
      }
    }
  }
});
test("cart, estimate and write preserve the earlier verified Identity expiry", async () => {
  const before = new Date(Date.now() + 60000).toISOString();
  const after = new Date(Date.now() + 30000).toISOString();
  for (const pair of [[before, after], [after, before]]) {
    const { port } = cartRecoveryFixture();
    let calls = 0;
    const transport = createCartTransport({ admit: nativeAdmission(async () => { calls++; return { enabled: true, session: { ...session(), sessionExpiresAt: pair[0] } }; }),
      cart: async () => ({ value: cart, expiresAt: Date.parse(pair[1]) }), estimate: async () => ({ value: estimate, expiresAt: Date.parse(pair[1]) }),
      replace: async (_store, _actor, _change, _signal, dispatch) => { dispatch(); return { value: receipt, expiresAt: Date.parse(pair[1]) }; },
    }, port);
    const expiresAt = Date.parse(after);
    assert.deepEqual(await transport.readVerifiedCart(storeId, signal()), { kind: "ready", cart, expiresAt });
    assert.deepEqual(await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal()), { kind: "ready", estimate, expiresAt });
    assert.deepEqual(await transport.replaceVerifiedCart(storeId, change, actorId, signal()), { ...receipt, expiresAt });
    assert.equal(calls, 3);
  }
});

test("expired, malformed and foreign Identity evidence cannot dispatch an owner operation", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const actor = "customer-cart-expiry";
  const good = { actorId: actor, role: "customer", sessionExpiresAt: "2026-12-01T00:01:00Z" };
  const { port } = cartRecoveryFixture();
  for (const value of [null, { ...good, role: "merchant" }, { ...good, sessionExpiresAt: "2026-11-31T00:01:00Z" }, { ...good, sessionExpiresAt: "2026-12-01T00:00:00Z" }]) {
    const transport = createCartTransport({ admit: nativeAdmission(async () => ({ enabled: true, session: value })), cart: unexpected, estimate: unexpected, replace: unexpected }, port);
    const malformed = value?.sessionExpiresAt === "2026-11-31T00:01:00Z";
    assert.deepEqual(await transport.readVerifiedCart(storeId, signal()), { kind: malformed ? "unavailable" : "signed-out" });
    await assert.rejects(transport.replaceVerifiedCart(storeId, change, actor, signal()), { code: malformed ? "OWNER_UNAVAILABLE" : "UNAUTHORIZED" });
    assert.equal(await readPending(port, actor), undefined);
  }
});

test("an elapsed initiating receipt cannot be reanchored to dispatch after wall-clock rollback", async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let mono = 0, reads = 0;
  t.mock.method(performance, "now", () => mono);
  const actor = "customer-cart-expiry";
  const first = { actorId: actor, role: "customer", sessionExpiresAt: new Date(start + 1000).toISOString() };
  const { port } = cartRecoveryFixture();
  const transport = createCartTransport({
    admit: nativeAdmission(async () => ({ enabled: true, session: first })),
    cart: async () => {
      reads++;
      mono = 2000;
      t.mock.timers.setTime(start + 2000);
      return ownerReceipt({ ...cart, actorId: actor });
    },
    estimate: unexpected,
    replace: unexpected,
  }, port);
  assert.deepEqual(await transport.readVerifiedCart(storeId, signal()), { kind: "signed-out" });
  t.mock.timers.setTime(start);
  await assert.rejects(transport.replaceVerifiedCart(storeId, change, actor, signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(reads, 1);
  assert.equal(await readPending(port, actor), undefined);
});

test("expiry after an admitted cart dispatch retains the command for exact replay under fresh evidence", async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let mono = 0;
  t.mock.method(performance, "now", () => mono);
  const actor = "customer-cart-expiry";
  const first = { actorId: actor, role: "customer", sessionExpiresAt: new Date(start + 1000).toISOString() };
  const { port } = cartRecoveryFixture();
  const sent = [];
  const transport = createCartTransport({
    admit: nativeAdmission(async () => ({ enabled: true, session: first })),
    cart: unexpected,
    estimate: unexpected,
    replace: async (_store, _actor, payload, _signal, dispatch) => {
      dispatch();
      sent.push(payload);
      mono = 2000;
      t.mock.timers.setTime(start + 2000);
      return ownerReceipt({ ...receipt, cart: { ...receipt.cart, actorId: actor } });
    },
  }, port);
  await assert.rejects(transport.replaceVerifiedCart(storeId, change, actor, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.deepEqual(sent, [change]);
  assert.deepEqual(await readPending(port, actor), change);
  const fresh = { ...first, sessionExpiresAt: new Date(start + 60000).toISOString() };
  const recovery = createCartTransport({
    admit: nativeAdmission(async () => ({ enabled: true, session: fresh })),
    cart: unexpected,
    estimate: unexpected,
    replace: async (_store, _actor, payload, _signal, dispatch) => {
      dispatch();
      sent.push(payload);
      return ownerReceipt({ ...receipt, cart: { ...receipt.cart, actorId: actor }, replay: true });
    },
  }, port);
  assert.equal((await recovery.replaceVerifiedCart(storeId, change, actor, signal())).replay, true);
  assert.deepEqual(sent, [change, change]);
  assert.equal(await readPending(port, actor), undefined);
});

test("cart follow-up binds exact family rather than actor alone", async () => {
  const { port } = cartRecoveryFixture();
  let family = familyId;
  let writes = 0;
  let estimates = 0;
  const transport = createCartTransport({ admit: browserAdmission(async () => ({ enabled: true, renewalRequired: false, session: { ...session(), familyId: family } })),
    cart: async () => ownerReceipt(cart), estimate: async () => { estimates++; return ownerReceipt(estimate); },
    replace: async (_store, _actor, _change, _signal, dispatch) => { writes++; dispatch(); return ownerReceipt(receipt); },
  }, port);
  const view = await transport.readVerifiedCart(storeId, signal());
  assert.equal(view.familyId, familyId);
  family = replacement;
  for (const previous of [undefined, familyId]) {
    assert.deepEqual(await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal(), previous), { kind: "signed-out" });
    await assert.rejects(transport.replaceVerifiedCart(storeId, change, actorId, signal(), previous), { code: "UNAUTHORIZED" });
  }
  assert.equal(estimates, 0);
  assert.equal(writes, 0);
  assert.equal(await readPending(port), undefined);
  const fresh = await transport.readVerifiedCart(storeId, signal());
  assert.equal(fresh.familyId, replacement);
  assert.equal((await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal(), fresh.familyId)).kind, "ready");
  assert.equal((await transport.replaceVerifiedCart(storeId, change, actorId, signal(), fresh.familyId)).cart.version, 2);
});

test("cart transport freezes the caller command before asynchronous Identity admission", async () => {
  const { port } = cartRecoveryFixture();
  const input = structuredClone(change), original = structuredClone(change);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const transport = createCartTransport({
    admit: nativeAdmission(async () => { entered.resolve(); await release.promise; return {enabled: true, session: session()}; }),
    cart: unexpected, estimate: unexpected,
    replace: async (_store, _actor, payload, _signal, dispatch) => {
      dispatch();
      assert.deepEqual(payload, original);
      return ownerReceipt(receipt);
    },
  }, port);
  const result = transport.replaceVerifiedCart(storeId, input, actorId, signal());
  await entered.promise;
  input.operationId = "cart-mutated-001";
  input.expectedVersion++;
  input.lines[0].quantity++;
  release.resolve();
  assert.deepEqual((await result).cart, receipt.cart);
});

test("settled Cart refusal expires while journal retirement waits and must retain the command", async t => {
  let wall = Date.now();
  const start = wall;
  t.mock.method(Date, "now", () => wall);
  const state = browser(t);
  const original = window.localStorage.getItem;
  window.localStorage.getItem = key => {
    if (state.observations() >= 3) wall = start + 2000;
    return original(key);
  };
  state.mode("conflict");
  await assert.rejects(replaceVerifiedCart(storeId, change, actorId, signal(), familyId), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(state.observations(), 3, "the owner settles exactly once");
  assert.equal(state.storage.size, 1);
  assert.deepEqual(JSON.parse([...state.storage.values()][0]), change);
});

test("native cart rejects an extra field and a browser family before touching commerce", async () => {
  for (const [value, expected] of [
    [{ ...session(), extra: true }, "unavailable"],
    [{ ...session(), familyId }, "signed-out"],
  ]) {
    const { port } = cartRecoveryFixture();
    let reads = 0;
    const transport = createCartTransport({
      admit: nativeAdmission(async () => ({ enabled: true, session: value })),
      cart: async () => { reads++; return ownerReceipt(cart); },
      estimate: unexpected, replace: unexpected,
    }, port);
    assert.deepEqual(await transport.readVerifiedCart(storeId, signal()), { kind: expected });
    assert.equal(reads, 0);
  }
});

test("an expired initiating native receipt cannot authorize a delayed cart dispatch", async t => {
  const start = Date.now();
  let wall = start, sent = 0;
  t.mock.method(Date, "now", () => wall);
  const { port } = cartRecoveryFixture();
  const transport = createCartTransport({
    admit: nativeAdmission(async () => ({ enabled: true, session: { ...session(), sessionExpiresAt: new Date(start + 1000).toISOString() } })),
    cart: unexpected, estimate: unexpected,
    replace: async (_store, _actor, _change, _signal, dispatch) => {
      wall = start + 2000;
      dispatch();
      sent++;
      return ownerReceipt(receipt);
    },
  }, port);
  await assert.rejects(transport.replaceVerifiedCart(storeId, change, actorId, signal()), { code: "UNAUTHORIZED" });
  assert.equal(sent, 0);
  assert.equal(await readPending(port), undefined);
});

test("cart recovery distinguishes expired original authority before dispatch from an uncertain sent generation", async t=>{
  const {createIdentityExpiryClock,parseVerifiedIdentitySession}=await import("@bthwani/identity");
  for(const phase of ["dispatch","settlement"])await t.test(phase,async t=>{
    const start=Date.now();let wall=start,elapsed=100,sent=0;
    t.mock.method(Date,"now",()=>wall);t.mock.method(performance,"now",()=>elapsed);
    const source=createIdentityExpiryClock();
    const proof=parseVerifiedIdentitySession({...session(),sessionExpiresAt:new Date(start+15000).toISOString()},source);
    wall=start+10000;source();wall=start;
    const {port}=cartRecoveryFixture();
    const transport=createCartTransport({
      admit:nativeAdmission(async()=>({enabled:true,session:proof})),
      cart:unexpected,estimate:unexpected,
      replace:async(_store,_actor,_change,_signal,dispatch)=>{
        if(phase==="dispatch")elapsed+=5001;
        dispatch();sent++;
        if(phase==="settlement")elapsed+=5001;
        return ownerReceipt(receipt);
      },
    },port);
    await assert.rejects(transport.replaceVerifiedCart(storeId,change,actorId,signal()),{code:phase==="dispatch"?"UNAUTHORIZED":"OPERATION_RESULT_UNKNOWN"});
    assert.equal(sent,phase==="dispatch"?0:1);
    assert.deepEqual(await readPending(port),phase==="dispatch"?undefined:change);
  });
});

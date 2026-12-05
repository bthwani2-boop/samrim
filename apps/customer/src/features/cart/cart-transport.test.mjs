import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { DshCartError } from "@bthwani/dsh";
import { identityOperations } from "@bthwani/identity";
import { GET as getEstimate } from "../../../app/api/customer-auth/cart-estimate+api.ts";
import { GET as getCart, PUT as putCart } from "../../../app/api/customer-auth/cart+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { cartRecoveryFixture } from "./cart-recovery-test-support.mjs";
import { createCartRecovery } from "./cart-session.ts";
import { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart } from "./cart-transport.web.ts";
import { createCartTransport } from "./cart-transport-core.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
const actorId = "customer-cart-test", storeId = "store-a", token = Buffer.alloc(32, 14).toString("base64url");
const browser = "http://localhost:18101";
const route = "/api/customer-auth/cart";
const change = { operationId: "cart-test-0001", expectedVersion: 1, lines: [{ offerId: "offer-a", quantity: 2 }] };
const line = { offerId: "offer-a", variantId: "variant-a", name: "Test", quantity: 2, previewUnitYer: "550", previewAvailable: true };
const cart = { actorId, storeId, version: 1, lines: [line] };
const receipt = { cart: { ...cart, version: 2 }, replay: false };
const estimate = { actorId, storeId, cartVersion: 1, lines: [{ offerId: "offer-a", variantId: "variant-a", quantity: 2, unitYer: "550", lineTotalYer: "1100" }], merchandiseSubtotalYer: "1100", checkoutReady: false };
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() });
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const signal = () => AbortSignal.timeout(5000);
const ownerReceipt = value => ({ value, expiresAt: Date.now() + 120000 });
const readPending = (port, actor, store) => createCartRecovery(port).read(actor, store, signal(), async pending => pending);
function request(method = "GET", path = route + "?storeId=store-a", body, extra = {}) {
  return new Request(browser + path, { method, headers: {
    Host: new URL(browser).host, Origin: browser, "Sec-Fetch-Site": "same-origin", Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(actorId),
    "X-Customer-Context": actorId, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...extra,
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
async function owners(t) {
  let revoked = false, revokeAfter = false, failure = 0, failureCode = "OWNER_UNAVAILABLE", identityReads = 0;
  const calls = [];
  const send = (res, code, data) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(data)); };
  const identity = await listen(t, (req, res) => {
    identityReads++;
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    if (revoked) res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
    return revoked ? send(res, 401, { error: "UNAUTHORIZED" }) : send(res, 200, session());
  });
  const owner = await listen(t, async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    let body = ""; for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, body ? JSON.parse(body) : null]);
    if (revokeAfter) revoked = true;
    if (failure) return send(res, failure, { error: failureCode });
    send(res, 200, req.method === "PUT" ? receipt : req.url.includes("merchandise-estimate") ? estimate : cart);
  });
  const config = { BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identity, BTHWANI_ISOLATED_DSH_ORIGIN: owner };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [key, val] of Object.entries(previous)) { if (val === undefined) delete process.env[key]; else process.env[key] = val; } });
  return { calls, identityReads: () => identityReads, fail: (status, code = "OWNER_UNAVAILABLE") => { failure = status; failureCode = code; }, revoke: () => { revokeAfter = true; } };
}
test("cart routes preserve owner read, command receipt and exact merchandise estimate", async t => {
  const state = await owners(t);
  assert.deepEqual(await (await getCart(request())).json(), cart);
  assert.deepEqual(await (await putCart(request("PUT", undefined, change))).json(), receipt);
  assert.deepEqual(await (await getEstimate(request("GET", route + "-estimate?storeId=store-a&expectedVersion=1"))).json(), estimate);
  assert.equal(state.calls.length, 3);
  assert.deepEqual(state.calls[1][2], change);
});
test("cart routes reject foreign context and malformed input, never admit revoked writes", async t => {
  const state = await owners(t);
  assert.equal((await getCart(request("GET", undefined, undefined, { "X-Customer-Context": "other" }))).status, 403);
  assert.equal((await putCart(request("PUT", undefined, { ...change, price: 1 }))).status, 400);
  for (const body of [
    JSON.stringify(change).replace('"expectedVersion":1', '"expectedVersion":1.00000000000000001'),
    JSON.stringify(change).replace('"quantity":2', '"quantity":2.00000000000000001'),
  ]) {
    const ambiguous = new Request(request("PUT", undefined, change), { body });
    assert.equal((await putCart(ambiguous)).status, 400);
  }
  assert.equal((await getEstimate(request("GET", route + "-estimate?storeId=store-a&expectedVersion=01"))).status, 400);
  assert.equal((await putCart(request("PUT", undefined, change, { Origin: "http://foreign.test" }))).status, 403);
  assert.equal(state.calls.length, 0);
  state.revoke();
  const denied = await putCart(request("PUT", undefined, change));
  assert.equal(denied.status, 503);
  assert.deepEqual(await denied.json(), { error: "OPERATION_RESULT_UNKNOWN" });
});
test("browser recovers the exact uncertain command, refuses a different command while retained", async t => {
  const state = await owners(t);
  const { port, storage } = cartRecoveryFixture();
  const old = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    navigator: { locks: { request: (key, options, run) => port.lock(key, options.signal, run) } },
  } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "window", old); else delete globalThis.window; });
  const realFetch = globalThis.fetch;
  const admittedSession = session();
  const expiresAt = Date.parse(admittedSession.sessionExpiresAt);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/api/customer-auth") return json({ enabled: true, renewalRequired: false, session: admittedSession });
    if (typeof url === "string" && url.startsWith(route)) {
      assert.equal(options.credentials, "same-origin"); assert.equal(options.headers.Authorization, undefined);
      const req = request(options.method, url, options.body ? JSON.parse(options.body) : undefined, options.headers);
      return options.method === "PUT" ? putCart(req) : url.startsWith(route + "-estimate") ? getEstimate(req) : getCart(req);
    }
    return realFetch(url, options);
  });
  assert.deepEqual(await readVerifiedCart(storeId, signal()), { kind: "ready", cart, expiresAt });
  assert.deepEqual(await readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal()), { kind: "ready", estimate, expiresAt });
  state.fail(503);
  await assert.rejects(replaceVerifiedCart(storeId, change, actorId, signal()), e => e instanceof DshCartError && e.code === "OPERATION_RESULT_UNKNOWN");
  state.fail(0);
  assert.deepEqual((await readVerifiedCart(storeId, signal())).pending, change);
  await assert.rejects(replaceVerifiedCart(storeId, { ...change, operationId: "cart-test-0002" }, actorId, signal()), e => e instanceof DshCartError && e.code === "CART_PENDING_RECONCILIATION");
  state.fail(0);
  assert.deepEqual(await replaceVerifiedCart(storeId, change, actorId, signal()), { ...receipt, expiresAt });
  assert.equal((await readVerifiedCart(storeId, signal())).pending, undefined);
  assert.deepEqual(state.calls.filter(c => c[0] === "PUT").map(c => c[2]), [change, change]);
});

test("transport admission failure retires fresh operation and cancellation fails closed", async () => {
  const { port } = cartRecoveryFixture();
  const actor = "customer-transport-preflight";
  const store = "store-b";
  const admit = async () => ({ enabled: true, session: { ...session(), actorId: actor } });
  const unexpected = async () => assert.fail("unexpected owner read");
  const transport = createCartTransport({
    admit, cart: unexpected, estimate: unexpected,
    replace: async () => { throw new DshCartError(503, "OWNER_UNAVAILABLE"); },
  }, port);
  await assert.rejects(transport.replaceVerifiedCart(store, change, actor, signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(await readPending(port, actor, store), undefined);
  const controller = new AbortController();
  let resume;
  const waiting = new Promise(resolve => { resume = resolve; });
  let late;
  const cancelled = createCartTransport({
    admit, cart: unexpected, estimate: unexpected,
    replace: async (_store, _actor, _command, _signal, dispatch) => {
      controller.abort();
      await waiting;
      try { dispatch(); } catch (error) { late = error; }
      throw new Error("no owner call");
    },
  }, port);
  await assert.rejects(cancelled.replaceVerifiedCart(store, change, actor, controller.signal));
  resume();
  assert.deepEqual(await readPending(port, actor, store), change);
  assert.ok(late);
});

test("owner read denial is unavailable while Identity remains admitted; revocation is independently confirmed", async t => {
  const state = await owners(t);
  const reads = [
    () => getCart(request()),
    () => getEstimate(request("GET", route + "-estimate?storeId=store-a&expectedVersion=1")),
  ];
  for (const status of [401, 403]) {
    state.fail(status, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE");
    for (const read of reads) {
      const before = state.identityReads();
      const reply = await read();
      assert.equal(reply.status, 503);
      assert.deepEqual(await reply.json(), { error: "OWNER_UNAVAILABLE" });
      assert.equal(state.identityReads() - before, 2);
    }
  }
  state.revoke();
  assert.equal((await reads[0]()).status, 401);
});

test("cart and estimate readbacks distinguish Identity from failed owner exchanges", async () => {
  const { port } = cartRecoveryFixture();
  for (const kind of ["cart", "estimate"]) {
    for (const status of [401, 403, 503]) {
      for (const [after, expected] of [
        [{ enabled: true, session: session() }, "unavailable"],
        [{ enabled: true, session: null }, "signed-out"],
        [{ enabled: true, session: { ...session(), actorId: "other" } }, "signed-out"],
        [{ enabled: false, session: null }, "unavailable"],
      ]) {
        let admissions = 0;
        const fail = async () => { throw new DshCartError(status, status === 401 ? "UNAUTHORIZED" : "FORBIDDEN"); };
        const transport = createCartTransport({
          admit: async () => ++admissions === 1 ? { enabled: true, session: session() } : after,
          cart: fail, estimate: fail, replace: async () => assert.fail("unexpected write"),
        }, port);
        const result = kind === "cart" ? await transport.readVerifiedCart(storeId, signal())
          : await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal());
        assert.deepEqual(result, { kind: expected }, kind + "/" + status);
        assert.equal(admissions, 2);
      }
    }
  }
});
test("cart, estimate and replacement preserve the earlier verified Identity expiry", async () => {
  const { port } = cartRecoveryFixture();
  const before = new Date(Date.now() + 60000).toISOString();
  const after = new Date(Date.now() + 30000).toISOString();
  for (const pair of [[before, after], [after, before]]) {
    let calls = 0;
    const transport = createCartTransport({
      admit: async () => ({ enabled: true, session: { ...session(), sessionExpiresAt: pair[calls++ % 2] } }),
      cart: async () => ownerReceipt(cart),
      estimate: async () => ownerReceipt(estimate),
      replace: async (_store, _actor, _change, _signal, dispatch) => { dispatch(); return ownerReceipt(receipt); },
    }, port);
    const expiresAt = Date.parse(after);
    assert.deepEqual(await transport.readVerifiedCart(storeId, signal()), { kind: "ready", cart, expiresAt });
    assert.deepEqual(await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal()), { kind: "ready", estimate, expiresAt });
    assert.deepEqual(await transport.replaceVerifiedCart(storeId, change, actorId, signal()), { ...receipt, expiresAt });
  }
});

test("expired and malformed Identity evidence fails closed before owner dispatch", async t => {
  const { port } = cartRecoveryFixture();
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const actor = "customer-cart-expiry";
  const good = { actorId: actor, role: "customer", sessionExpiresAt: "2026-12-01T00:01:00Z" };
  const unread = async () => assert.fail("unauthorized owner dispatch");
  for (const value of [null, { ...good, role: "merchant" }, { ...good, sessionExpiresAt: "2026-11-31T00:01:00Z" },
    { ...good, sessionExpiresAt: "2026-12-01T00:00:00Z" }]) {
    const transport = createCartTransport({
      admit: async () => ({ enabled: true, session: value }), cart: unread, estimate: unread, replace: unread,
    }, port);
    assert.deepEqual(await transport.readVerifiedCart(storeId, signal()), { kind: "signed-out" });
    await assert.rejects(transport.replaceVerifiedCart(storeId, change, actor, signal()), { code: "UNAUTHORIZED" });
    assert.equal(await readPending(port, actor, storeId), undefined);
  }
  const first = { ...good, sessionExpiresAt: "2026-12-01T00:00:01Z" };
  let calls = 0;
  const transport = createCartTransport({
    admit: async () => ({ enabled: true, session: ++calls % 2 === 1 ? first : good }),
    cart: async () => { t.mock.timers.setTime(Date.parse("2026-12-01T00:00:02Z")); return ownerReceipt({ ...cart, actorId: actor }); },
    estimate: unread,
    replace: async (_store, _actor, _change, _signal, dispatch) => {
      dispatch();
      t.mock.timers.setTime(Date.parse("2026-12-01T00:00:02Z"));
      return ownerReceipt({ ...receipt, cart: { ...receipt.cart, actorId: actor } });
    },
  }, port);
  assert.deepEqual(await transport.readVerifiedCart(storeId, signal()), { kind: "signed-out" });
  t.mock.timers.setTime(Date.parse("2026-12-01T00:00:00Z"));
  await assert.rejects(transport.replaceVerifiedCart(storeId, change, actor, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.deepEqual(await readPending(port, actor, storeId), change);
  const recovery = createCartTransport({
    admit: async () => ({ enabled: true, session: good }), cart: unread, estimate: unread,
    replace: async (_store, _actor, _change, _signal, dispatch) => {
      dispatch();
      return ownerReceipt({ ...receipt, cart: { ...receipt.cart, actorId: actor }, replay: true });
    },
  }, port);
  assert.equal((await recovery.replaceVerifiedCart(storeId, change, actor, signal())).replay, true);
  assert.equal(await readPending(port, actor, storeId), undefined);
});

test("cart command admits all twenty full escaped offer IDs without weakening rejection", async t => {
  const state = await owners(t);
  state.fail(409, "CART_VERSION_OR_OPERATION_CONFLICT");
  const command = {
    operationId: "a".repeat(128), expectedVersion: 1,
    lines: Array.from({ length: 20 }, (_, i) => ({ offerId: "a".repeat(62) + String(i).padStart(2, "0"), quantity: 2147483647 })),
  };
  const escaped = text => text.replaceAll("a", "\\u0061");
  const raw = JSON.stringify(command)
    .replaceAll(command.operationId, escaped(command.operationId))
    .replaceAll(/"a{62}\d{2}"/g, text => escaped(text));
  assert.ok(Buffer.byteLength(raw) > 8192);
  const send = body => putCart(new Request(request("PUT", undefined, change), { body }));
  assert.equal((await send(raw)).status, 409);
  assert.deepEqual(state.calls[0][2], command);
  assert.equal((await send(raw.padEnd(16384, " "))).status, 409);
  assert.equal((await send(raw.padEnd(16385, " "))).status, 400);
  assert.equal((await send(JSON.stringify({ ...command, lines: [...command.lines, { offerId: "extra", quantity: 1 }] }))).status, 400);
  assert.equal(state.calls.length, 2);
});

test("browser cart follow-up requires the family observed by its visible cart", async () => {
  const { port } = cartRecoveryFixture();
  const first = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  let familyId = first, writes = 0, estimates = 0;
  const transport = createCartTransport({
    admit: async () => ({ enabled: true, session: { ...session(), familyId } }),
    cart: async () => ownerReceipt(cart),
    estimate: async () => { estimates++; return ownerReceipt(estimate); },
    replace: async (_store, _actor, _change, _signal, dispatch) => { writes++; dispatch(); return ownerReceipt(receipt); },
  }, port);
  const view = await transport.readVerifiedCart(storeId, signal());
  assert.equal(view.familyId, first);
  familyId = replacement;
  assert.deepEqual(await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal()), { kind: "signed-out" });
  await assert.rejects(transport.replaceVerifiedCart(storeId, change, actorId, signal()), { code: "UNAUTHORIZED" });
  assert.deepEqual(await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal(), first), { kind: "signed-out" });
  await assert.rejects(transport.replaceVerifiedCart(storeId, change, actorId, signal(), first), { code: "UNAUTHORIZED" });
  assert.equal(estimates, 0);
  assert.equal(writes, 0);
  assert.equal(await readPending(port, actorId, storeId), undefined);
  const fresh = await transport.readVerifiedCart(storeId, signal());
  assert.equal(fresh.familyId, replacement);
  assert.equal((await transport.readVerifiedCartMerchandiseEstimate(storeId, 1, actorId, signal(), fresh.familyId)).kind, "ready");
  assert.equal((await transport.replaceVerifiedCart(storeId, change, actorId, signal(), fresh.familyId)).cart.version, 2);
});

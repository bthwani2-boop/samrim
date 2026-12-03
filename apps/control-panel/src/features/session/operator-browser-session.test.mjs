import assert from "node:assert/strict";
import test from "node:test";
import {
  endOperatorBrowserSession,
  notifyOperatorSessionChanged,
  readLockedOperatorBrowserSession,
  subscribeOperatorSessionChanged,
  withOperatorBrowserSession,
} from "./operator-browser-session.ts";

const sessionLock = "bthwani-operator-session";

test("native exclusive session lock retains ownership until the operation settles", { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const order = [];
  const first = withOperatorBrowserSession(async () => {
    order.push("first");
    entered.resolve();
    await release.promise;
    order.push("settled");
    return 17;
  });
  await entered.promise;
  const second = withOperatorBrowserSession(async () => {
    order.push("second");
    return 29;
  });
  try {
    const state = await navigator.locks.query();
    assert.deepEqual(state.held.filter(lock => lock.name === sessionLock).map(lock => lock.mode), ["exclusive"]);
    assert.deepEqual(state.pending.filter(lock => lock.name === sessionLock).map(lock => lock.mode), ["exclusive"]);
    assert.deepEqual(order, ["first"]);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  assert.deepEqual(await Promise.all([first, second]), [17, 29]);
  assert.deepEqual(order, ["first", "settled", "second"]);
});

test("failed session operation releases its native lock; unsupported locking refuses dispatch", { timeout: 5000 }, async t => {
  const failure = new Error("synthetic exchange failure");
  await assert.rejects(withOperatorBrowserSession(async () => { throw failure; }), error => error === failure);
  assert.equal(await withOperatorBrowserSession(async () => "recovered"), "recovered");
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  t.after(() => Object.defineProperty(globalThis, "navigator", original));
  let dispatched = false;
  await assert.rejects(withOperatorBrowserSession(async () => { dispatched = true; }));
  assert.equal(dispatched, false);
});

test("native session notifications recognize only the change signal and close their channels", { timeout: 5000 }, async t => {
  const NativeChannel = globalThis.BroadcastChannel;
  const channels = [];
  const closed = new Set();
  class ObservedChannel extends NativeChannel {
    constructor(name) {
      super(name);
      channels.push(this);
    }
    close() {
      closed.add(this);
      super.close();
    }
  }
  globalThis.BroadcastChannel = ObservedChannel;
  t.after(() => {
    for (const channel of channels) channel.close();
    globalThis.BroadcastChannel = NativeChannel;
  });
  let changes = 0;
  const unsubscribe = subscribeOperatorSessionChanged(() => { changes++; });
  const receiver = channels[0];
  assert.equal(receiver.name, sessionLock);
  const sender = new NativeChannel(sessionLock);
  t.after(() => sender.close());
  const receive = () => new Promise(resolve => receiver.addEventListener("message", event => resolve(event.data), { once: true }));
  for (const invalid of [null, { changed: true }, "CHANGED"]) {
    const delivered = receive();
    sender.postMessage(invalid);
    assert.deepEqual(await delivered, invalid);
    assert.equal(changes, 0);
  }
  const delivered = receive();
  notifyOperatorSessionChanged();
  assert.equal(await delivered, "changed");
  assert.equal(changes, 1);
  assert.equal(channels.length, 2);
  assert.ok(closed.has(channels[1]), "one-shot sender must close");
  unsubscribe();
  assert.ok(closed.has(receiver), "subscription must close");
});

test("missing or unavailable broadcast support cannot turn an advisory notification into a failure", t => {
  const original = globalThis.BroadcastChannel;
  t.after(() => { globalThis.BroadcastChannel = original; });
  for (const replacement of [undefined, class {
    constructor() { throw new Error("channel unavailable"); }
  }]) {
    globalThis.BroadcastChannel = replacement;
    assert.doesNotThrow(() => notifyOperatorSessionChanged());
    const unsubscribe = subscribeOperatorSessionChanged(() => assert.fail("unexpected notification"));
    assert.doesNotThrow(unsubscribe);
  }
});

test("explicit logout retry re-verifies the actor and never treats unknown owner results as settled", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const calls = [];
  let replies = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/auth/session");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal instanceof AbortSignal);
    const held = (await navigator.locks.query()).held.filter(lock => lock.name === sessionLock);
    assert.equal(held.length, 1, "actor read and logout must share exclusive browser ownership");
    calls.push(init.method);
    assert.ok(replies.length, "unexpected request");
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const current = (actorId = "operator-a") => json({ authenticated: true, role: "operator", actorId, sessionExpiresAt: new Date(Date.now() + 60_000).toISOString(), grants: [], originalOperator: false });
  const unavailable = () => json({ code: "OWNER_UNAVAILABLE" }, 503);
  async function attempt(receipts, expected, methods) {
    replies = receipts;
    calls.length = 0;
    assert.equal(await endOperatorBrowserSession("operator-a"), expected);
    assert.deepEqual(calls, methods);
    assert.equal(replies.length, 0);
  }
  await attempt([current(), unavailable()], "unconfirmed", ["GET", "POST"]);
  await attempt([unavailable()], "unconfirmed", ["GET"]);
  await attempt([json({ authenticated: true, role: "operator" })], "unconfirmed", ["GET"]);
  await attempt([json({ code: "OWNER_UNAVAILABLE" }, 401)], "unconfirmed", ["GET"]);
  await attempt([new Error("connection interrupted")], "unconfirmed", ["GET"]);
  await attempt([current("operator-b")], "settled", ["GET"]);
  await attempt([json({ code: "UNAUTHORIZED" }, 401)], "settled", ["GET"]);
  await attempt([current(), new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })], "settled", ["GET", "POST"]);
  await attempt([current(), new Error("unknown mutation result")], "unconfirmed", ["GET", "POST"]);
  await attempt([current(), new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })], "settled", ["GET", "POST"]);
  assert.equal(await endOperatorBrowserSession(""), "unconfirmed");
});

test("ambiguous or stale session receipts never settle logout or dispatch revocation", async t => {
  const calls = [];
  let receipt;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls.push(init.method);
    return init.method === "GET" ? receipt : new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  });
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  const valid = { authenticated: true, role: "operator", actorId: "operator-a",
    sessionExpiresAt: new Date(Date.now() + 60_000).toISOString(), grants: [], originalOperator: false };
  const cases = [
    new Response('{"code":"OTHER","code":"UNAUTHORIZED"}', { status: 401, headers }),
    Response.json({ code: "UNAUTHORIZED", extra: true }, { status: 401, headers }),
    Response.json({ code: "UNAUTHORIZED" }, { status: 401 }),
    Response.json({ ...valid, sessionExpiresAt: "2000-01-01T00:00:00Z" }, { headers }),
    Response.json({ ...valid, grants: ["finance", "finance"] }, { headers }),
    Response.json({ ...valid, actorId: "operator-b", originalOperator: null }, { headers }),
    Response.json({ ...valid, extra: true }, { headers }),
    Response.json({ ...valid, grants: ["unknown"] }, { headers }),
    Response.json({ ...valid, actorId: " " }, { headers }),
    Response.json({ ...valid }, { headers: { "Cache-Control": 'public, x="a, no-store, b"' } }),
  ];
  for (const candidate of cases) {
    receipt = candidate;
    calls.length = 0;
    assert.equal(await endOperatorBrowserSession("operator-a"), "unconfirmed");
    assert.deepEqual(calls, ["GET"]);
  }
});

test("all locked readers admit only the exact current session or canonical denial", async t => {
  let receipt;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal((await navigator.locks.query()).held.some(lock => lock.name === sessionLock), true);
    return receipt;
  });
  const headers = { "Cache-Control": "private, no-store, max-age=0" };
  const session = { actorId: "operator-a", sessionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    grants: ["finance"], originalOperator: false };
  receipt = Response.json({ authenticated: true, role: "operator", ...session }, { headers });
  assert.deepEqual(await withOperatorBrowserSession(readLockedOperatorBrowserSession), session);
  receipt = Response.json({ code: "UNAUTHORIZED" }, { status: 401, headers });
  assert.equal(await withOperatorBrowserSession(readLockedOperatorBrowserSession), null);
  receipt = Response.json({ code: "OTHER" }, { status: 401, headers });
  await assert.rejects(withOperatorBrowserSession(readLockedOperatorBrowserSession));
});

test("logout receipt must be private, empty and unambiguous", async t => {
  let logout;
  const calls = [];
  const headers = { "Cache-Control": "private, no-store, max-age=0" };
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls.push(init.method);
    return init.method === "GET"
      ? Response.json({ authenticated: true, role: "operator", actorId: "operator-a",
        sessionExpiresAt: new Date(Date.now() + 60_000).toISOString(), grants: [], originalOperator: false }, { headers })
      : logout;
  });
  for (const receipt of [
    new Response(null, { status: 204 }),
    new Response(null, { status: 204, headers: { ...headers, "Content-Length": "1" } }),
    new Response(null, { status: 204, headers: { ...headers, "Transfer-Encoding": "chunked" } }),
  ]) {
    logout = receipt;
    calls.length = 0;
    assert.equal(await endOperatorBrowserSession("operator-a"), "unconfirmed");
    assert.deepEqual(calls, ["GET", "POST"]);
  }
  logout = new Response(null, { status: 204, headers });
  assert.equal(await endOperatorBrowserSession("operator-a"), "settled");
});

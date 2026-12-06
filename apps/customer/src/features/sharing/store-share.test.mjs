import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { getPublicStore } from "@bthwani/dsh";
import { createStorefrontShareAction } from "./store-share.ts";

const origin = "https://customer.example";
const url = origin + "/storefront/store-a";
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function harness(t, options = {}) {
  let visible = true;
  const reads = [], handoffs = [], states = [];
  const action = createStorefrontShareAction({
    storeId: options.storeId ?? "store-a",
    offerId: options.offerId,
    origin: options.origin ?? origin,
    visible: () => visible,
    async read(id, signal) {
      reads.push({ id, signal });
      return options.read ? options.read(id, signal) : { id };
    },
    async handoff(value) {
      handoffs.push(value);
      return options.handoff ? options.handoff(value) : "copied";
    },
    publish: state => states.push(state),
  });
  t.after(() => action.stop());
  return { action, reads, handoffs, states, setVisible: value => { visible = value; } };
}

test("invalid routes and origins never dispatch an owner read or handoff", async t => {
  for (const target of ["", "http://customer.example", "https://customer.example/path",
    "https://customer.example/?a=b", "https://customer.example/#x", "https://user@customer.example",
    "https://customer.example/../", "http://10.0.2.2:18101", " https://customer.example",
    "javascript:alert(1)"]) {
    const h = harness(t, { origin: target });
    await h.action.start();
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.handoffs, []);
  }
  for (const id of ["", ".", "..", "../admin", "a/b", "a\\b", "bad\nstore",
    "store name", " store-a", "store-a ", "Store-A", "store_a", "%2fadmin", "a".repeat(65)]) {
    const h = harness(t, { storeId: id });
    await h.action.start();
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.handoffs, []);
  }
});

test("each explicit action reads current public Store before handoff", async t => {
  const h = harness(t);
  await h.action.start();
  await h.action.start();
  assert.deepEqual(h.reads.map(read => read.id), ["store-a", "store-a"]);
  assert.deepEqual(h.handoffs, [url, url]);
  assert.deepEqual(h.states, ["verifying", "handoff", "copied", "verifying", "handoff", "copied"]);
});

test("foreign Store, withdrawal and failed handoff never report success", async t => {
  for (const read of [async () => ({ id: "store-b" }), async () => { throw new Error("NOT_FOUND"); }]) {
    const h = harness(t, { read });
    await h.action.start();
    assert.deepEqual(h.handoffs, []);
    assert.equal(h.states.at(-1), "verification-failed");
  }
  const h = harness(t, { handoff: async () => { throw new Error("Clipboard unavailable"); } });
  await h.action.start();
  assert.deepEqual(h.handoffs, [url]);
  assert.equal(h.states.at(-1), "handoff-failed");
});

test("a stalled read expires, releases the slot, and cannot dispatch later", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = deferred();
  let reads = 0;
  const h = harness(t, { read: async id => ++reads === 1 ? stalled.promise : { id } });
  const first = h.action.start();
  await h.action.start();
  assert.equal(h.reads.length, 1);
  t.mock.timers.tick(12000);
  await first;
  assert.equal(h.reads[0].signal.aborted, true);
  assert.equal(h.states.at(-1), "verification-failed");
  assert.deepEqual(h.handoffs, []);
  await h.action.start();
  stalled.resolve({ id: "store-a" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.handoffs, [url]);
  assert.equal(h.states.at(-1), "copied");
});

test("concealing immediately aborts a read and prevents late publication even after refocus", async t => {
  const stalled = deferred();
  let reads = 0;
  const h = harness(t, { read: async id => ++reads === 1 ? stalled.promise : { id } });
  const first = h.action.start();
  h.setVisible(false);
  h.action.conceal();
  await first;
  assert.equal(h.reads[0].signal.aborted, true);
  assert.equal(h.states.at(-1), "idle");
  await h.action.start();
  assert.equal(h.reads.length, 1);
  h.setVisible(true);
  await h.action.start();
  stalled.resolve({ id: "store-a" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.handoffs, [url]);
  assert.equal(h.states.at(-1), "copied");
});

test("foreground is independently checked before handoff even if a hide event has not run", async t => {
  const reading = deferred();
  const h = harness(t, { read: () => reading.promise });
  const pending = h.action.start();
  h.setVisible(false);
  reading.resolve({ id: "store-a" });
  await pending;
  assert.deepEqual(h.handoffs, []);
  assert.equal(h.states.at(-1), "idle");
});

test("a dispatched handoff remains exclusive across hide and refocus; detached success is suppressed", async t => {
  const completion = deferred();
  let calls = 0;
  const h = harness(t, { handoff: () => ++calls === 1 ? completion.promise : Promise.resolve("copied") });
  const pending = h.action.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.states.at(-1), "handoff");
  h.setVisible(false);
  h.action.conceal();
  h.setVisible(true);
  await h.action.start();
  assert.deepEqual(h.handoffs, [url]);
  completion.resolve("copied");
  await pending;
  assert.equal(h.states.at(-1), "idle");
  assert.ok(!h.states.includes("copied"));
  await h.action.start();
  assert.deepEqual(h.handoffs, [url, url]);
  assert.equal(h.states.at(-1), "copied");
});

test("unmount cancels verification without publishing a detached state", async t => {
  const reading = deferred();
  const h = harness(t, { read: () => reading.promise });
  const pending = h.action.start();
  h.action.stop();
  await pending;
  reading.resolve({ id: "store-a" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.reads[0].signal.aborted, true);
  assert.deepEqual(h.states, ["verifying"]);
  assert.deepEqual(h.handoffs, []);
});

test("actual SDK HTTP recheck rejects withdrawal, foreign data and redirects", async t => {
  const store = { id: "store-a", name: "متجر", cityId: "sanaa", verticalId: "grocery",
    orderabilityStatus: "CLOSED_BY_SCHEDULE", orderingAvailable: false };
  let mode = "ok";
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie });
    if (mode === "redirect") { res.writeHead(302, { Location: "/private" }); res.end(); return; }
    res.writeHead(mode === "withdrawn" ? 404 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(mode === "withdrawn" ? { error: "NOT_FOUND" } :
      mode === "wrong" ? { ...store, id: "store-b" } :
      mode === "private" ? { ...store, secretField: "not-public" } : store));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const owner = "http://127.0.0.1:" + server.address().port;
  const h = harness(t, { read: (id, signal) => getPublicStore(owner, id, signal) });
  await h.action.start();
  assert.equal(h.states.at(-1), "copied");
  for (const next of ["withdrawn", "wrong", "private", "redirect"]) {
    mode = next;
    await h.action.start();
    assert.equal(h.states.at(-1), "verification-failed");
  }
  assert.deepEqual(h.handoffs, [url]);
  assert.deepEqual(requests, Array.from({ length: 5 }, () => ({
    method: "GET", url: "/v1/public/stores/store-a", auth: undefined, cookie: undefined,
  })));
});

test("Offer sharing verifies the exact current Store and Offer before handing off", async t => {
  const read = async () => ({ id: "offer-a", storeId: "store-a" });
  const valid = harness(t, { offerId: "offer-a", read });
  await valid.action.start();
  assert.deepEqual(valid.handoffs, [url + "?offer=offer-a"]);
  for (const options of [
    { offerId: "../private", read },
    { offerId: "offer-a", read: async () => ({ id: "offer-b", storeId: "store-a" }) },
    { offerId: "offer-a", read: async () => ({ id: "offer-a", storeId: "store-b" }) },
    { offerId: "offer-a", read: async () => { throw new Error("NOT_FOUND"); } },
  ]) {
    const h = harness(t, options);
    await h.action.start();
    assert.deepEqual(h.handoffs, []);
  }
});

test("a ready owner response cannot hand off after the monotonic deadline even before the timer callback runs", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const offerId of [undefined, "offer-a"]) {
    for (const elapsed of [11999, 12000, 12001]) {
      const reading = deferred();
      const h = harness(t, { offerId, read: () => reading.promise });
      const pending = h.action.start();
      now += elapsed;
      reading.resolve(offerId === undefined ? { id: "store-a" } : { id: offerId, storeId: "store-a" });
      await pending;
      assert.deepEqual(h.handoffs, elapsed < 12000 ? [offerId ? url + "?offer=offer-a" : url] : []);
      assert.equal(h.states.at(-1), elapsed < 12000 ? "copied" : "verification-failed");
      if (elapsed >= 12000) assert.equal(h.reads[0].signal.aborted, true);
    }
  }
});

test("canonical Customer browser Store and Offer links retain the verified handoff", async t => {
  const canonical = "http://customer.bthwani.localhost:8081";
  const store = harness(t, { origin: canonical });
  await store.action.start();
  assert.deepEqual(store.handoffs, [canonical + "/storefront/store-a"]);
  assert.equal(store.states.at(-1), "copied");
  const offer = harness(t, { origin: canonical, offerId: "offer-a",
    read: async () => ({ id: "offer-a", storeId: "store-a" }) });
  await offer.action.start();
  assert.deepEqual(offer.handoffs, [canonical + "/storefront/store-a?offer=offer-a"]);
  assert.equal(offer.states.at(-1), "copied");
});

test("share rejects a corrupt initial clock before owner dispatch", async t => {
  let now = NaN;
  t.mock.method(performance, "now", () => now);
  for (const invalid of [NaN, Infinity, -Infinity]) {
    now = invalid;
    const h = harness(t);
    await h.action.start();
    assert.equal(h.reads.length, 0);
    assert.deepEqual(h.handoffs, []);
    assert.equal(h.states.at(-1), "verification-failed");
    now = 100;
    await h.action.start();
    assert.deepEqual(h.handoffs, [url]);
  }
});

test("share rejects corrupt or regressing elapsed time before Store and Offer handoff", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const offerId of [undefined, "offer-a"]) {
    for (const invalid of [99, NaN, -Infinity]) {
      now = 100;
      const reading = deferred();
      const h = harness(t, { offerId, read: () => reading.promise });
      const pending = h.action.start();
      now = invalid;
      reading.resolve(offerId === undefined ? { id: "store-a" } : { id: offerId, storeId: "store-a" });
      await pending;
      assert.deepEqual(h.handoffs, []);
      assert.equal(h.states.at(-1), "verification-failed");
    }
  }
});

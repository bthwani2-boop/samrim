import assert from "node:assert/strict";
import { test } from "node:test";
import { requestMerchantOwnerDocument } from "./merchant-owner-web.ts";

function browser(t, onLock = () => {}) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { locks: { request: async (_name, options, run) => {
      onLock();
      assert.equal(options.mode, "shared");
      options.signal.throwIfAborted();
      return run();
    } } },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  });
  const controller = new AbortController();
  return (method) => requestMerchantOwnerDocument({
    query: new URLSearchParams({ catalog: "store-a" }), actorId: "merchant-fixture",
    method, signal: controller.signal,
  });
}

test("Merchant browser discards response headers arriving at the elapsed request cutoff", async (t) => {
  const read = browser(t);
  let now = 0;
  let cancelled = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now = 20000;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
  await assert.rejects(read("GET"), { code: "OWNER_NETWORK_UNAVAILABLE" });
  assert.equal(cancelled, 1);
});

test("Merchant browser mutation acknowledgements arriving after the elapsed cutoff stay unknown", async (t) => {
  const read = browser(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now = 19000;
    const bytes = new TextEncoder().encode('{"done":true}');
    return new Response(new ReadableStream({
      pull(controller) {
        now = 20001;
        controller.enqueue(bytes);
        controller.close();
      },
    }, { highWaterMark: 0 }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
  await assert.rejects(read("PATCH"), { code: "OPERATION_RESULT_UNKNOWN" });
});

test("Merchant browser preserves an admissible private reply before the cutoff", async (t) => {
  const read = browser(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now = 19999;
    return Response.json({ catalog: [] }, { headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await read("GET"), { status: 200, document: { catalog: [] } });
});

test("Merchant browser actor admission matches the Identity byte and scalar contract before locking or dispatch", async t => {
  let locks = 0;
  browser(t, () => { locks++; });
  let calls = 0;
  let encoded;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    encoded = new Headers(init.headers).get("X-Merchant-Context");
    return Response.json({ catalog: [] }, { headers: { "Cache-Control": "no-store" } });
  });
  const send = actorId => requestMerchantOwnerDocument({
    query: new URLSearchParams({ catalog: "store-a" }), actorId, method: "GET",
    signal: new AbortController().signal,
  });
  for (const invalid of ["", " actor", "actor ", "a\u0000b", "a\u0085b", "\ud800", "a".repeat(129), "界".repeat(43), "🙂".repeat(33)]) {
    await assert.rejects(send(invalid), { status: 403, code: "MERCHANT_CONTEXT_CHANGED" });
    assert.equal(calls, 0);
    assert.equal(locks, 0);
  }
  for (const valid of ["actor", "界".repeat(42) + "ab", "🙂".repeat(32), "\ufeffactor", "a b", "مستخدم"]) {
    assert.deepEqual(await send(valid), { status: 200, document: { catalog: [] } });
    assert.equal(encoded, encodeURIComponent(valid));
  }
  assert.equal(calls, 6);
  assert.equal(locks, 6);
});

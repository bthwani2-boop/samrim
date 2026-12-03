import assert from "node:assert/strict";
import { test } from "node:test";
import { requestMerchantOwnerDocument } from "./merchant-owner-web.ts";

function browser(t) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { locks: { request: async (_name, options, run) => {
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

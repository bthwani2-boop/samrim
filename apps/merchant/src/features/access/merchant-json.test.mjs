import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { discardMerchantResponse, readMerchantJSON, readMutationBody } from "./merchant-json.ts";

const encoder = new TextEncoder();
const json = { "Content-Type": "application/json" };
const request = (body, headers = json, signal) =>
  new Request("http://localhost/api/merchant", { method: "POST", body, headers, signal, duplex: "half" });
const read = (message, limit = 64, deadline = 1000, signal = new AbortController().signal) =>
  readMerchantJSON(message, signal, limit, deadline);

test("rejects inconsistent, duplicate, ambiguous and unbounded HTTP framing", async () => {
  for (const headers of [
    { ...json, "Content-Length": "1" },
    { ...json, "Content-Length": "50" },
    { ...json, "Content-Length": "0" },
    { ...json, "Content-Length": "65" },
    { ...json, "Content-Length": "9007199254740993" },
    { ...json, "Content-Length": "7, 7" },
    { ...json, "Content-Length": "" },
    { ...json, "Content-Length": "7", "Transfer-Encoding": "chunked" },
    { ...json, "Transfer-Encoding": "gzip" },
    { ...json, "Content-Encoding": "gzip" },
    { ...json, "Content-Encoding": "unknown" },
    { "Content-Type": "text/plain" },
    {},
  ]) {
    const incoming = request('{"a":1}', headers);
    assert.equal(await readMutationBody(incoming, 64), null, JSON.stringify(headers));
    assert.equal(incoming.body.locked, false);
  }
  for (const limit of [0, -1, 1.5, Infinity, NaN]) {
    assert.equal(await read(request('{"a":1}'), limit), null);
  }
  for (const deadline of [0, -1, 1.5, Infinity, NaN]) {
    assert.equal(await read(request('{"a":1}'), 64, deadline), null);
  }
});

test("accepts bounded exact octets, chunked requests and case-insensitive media type", async () => {
  const bytes = encoder.encode('{"name":"صنعاء"}');
  const body = new ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, 10)); c.enqueue(bytes.subarray(10)); c.close(); } });
  const incoming = request(body, { "Content-Type": "Application/JSON; charset=utf-8", "Content-Length": String(bytes.length), "Content-Encoding": "identity" });
  assert.deepEqual(await readMutationBody(incoming, bytes.length), { name: "صنعاء" });
  assert.equal(incoming.body.locked, false);
  assert.deepEqual(await read(request('{"a":1}', { ...json, "Transfer-Encoding": "chunked" })), { a: 1 });
  assert.deepEqual(await read(new Response('{"a":1}', { headers: { ...json, "Content-Length": "7" } })), { a: 1 });
});

test("rejects overflow, malformed JSON, invalid UTF-8, unknown response coding and stream errors", async () => {
  for (const body of ['{"a":12345678}', "{", Uint8Array.of(255)]) {
    assert.equal(await read(request(body), 8), null);
  }
  const errorBody = new ReadableStream({ start(c) { c.error(new Error("synthetic read error")); } });
  assert.equal(await read(request(errorBody)), null);
  assert.equal(errorBody.locked, false);
  assert.equal(await read(new Response('{"a":1}', { headers: { ...json, "Content-Encoding": "unknown" } })), null);
  assert.equal(await read(new Response('{"a":1}', { headers: { ...json, "Content-Length": "1" } })), null);
});

test("real loopback Fetch decoding uses decoded byte limit, not compressed wire length", async t => {
  const body = '{"name":"صنعاء"}';
  const wire = gzipSync(body);
  const server = createServer((_req, res) => {
    res.writeHead(200, { ...json, "Content-Encoding": "gzip", "Content-Length": wire.length });
    res.end(wire);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = "http://127.0.0.1:" + server.address().port;
  const reply = await fetch(url);
  const bound = encoder.encode(body).length;
  assert.notEqual(wire.length, bound);
  assert.deepEqual(await read(reply, bound), { name: "صنعاء" });
  assert.equal(await read(await fetch(url), bound - 1), null);
});

test("absent or locked stream remains untouched", async () => {
  assert.equal(await read(new Response(null)), null);
  const reply = new Response(new ReadableStream({}));
  const reader = reply.body.getReader();
  try {
    assert.equal(await read(reply), null);
    assert.equal(reply.body.locked, true);
  } finally { await reader.cancel(); reader.releaseLock(); }
});

test("rejected metadata cancels even when cleanup never finishes", async () => {
  let cancelled = 0;
  const body = new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}); } });
  const reply = new Response(body);
  assert.equal(await read(reply), null);
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
});

test("pre-abort, active abort and absolute deadline release stalled streams", async () => {
  for (const mode of ["pre", "active", "deadline"]) {
    const abort = new AbortController();
    let cancelled = 0;
    const body = new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { cancelled++; throw new Error("synthetic cleanup rejection"); } });
    const reply = new Response(body, { headers: json });
    if (mode === "pre") abort.abort();
    const keepAlive = setTimeout(() => {}, 300);
    try {
      const pending = read(reply, 64, 25, abort.signal);
      if (mode === "active") abort.abort();
      assert.equal(await pending, null);
      assert.equal(cancelled, 1);
      assert.equal(body.locked, false);
    } finally { clearTimeout(keepAlive); }
  }
  assert.deepEqual(await read(request('{"a":1}')), { a: 1 });
});

test("disposal never awaits, steals a reader or propagates cleanup failure", async () => {
  let cancelled = 0;
  const pending = new Response(new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}); } }));
  assert.equal(discardMerchantResponse(pending), undefined);
  assert.equal(cancelled, 1);
  const locked = new Response(new ReadableStream({ cancel() { assert.fail("locked body"); } }));
  const reader = locked.body.getReader();
  try { discardMerchantResponse(locked); assert.equal(locked.body.locked, true); } finally { reader.releaseLock(); }
  const consumed = new Response('{"a":1}');
  await consumed.text();
  discardMerchantResponse(consumed);
  discardMerchantResponse(new Response(null));
  for (const reply of [
    { get body() { throw new Error("adapter accessor"); } },
    { bodyUsed: false, body: { locked: false, cancel() { throw new Error("sync"); } } },
    { bodyUsed: false, body: { locked: false, cancel() { return Promise.reject(new Error("async")); } } },
  ]) assert.equal(discardMerchantResponse(reply), undefined);
  await new Promise(resolve => setImmediate(resolve));
});

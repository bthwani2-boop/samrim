import assert from "node:assert/strict";
import test from "node:test";
import { readOperatorPermissionReceipt } from "./operator-permission-receipt.ts";

const command = Object.freeze({ permission: "operations", state: "ACTIVE", expectedVersion: 0, operationId: "fixture-receipt", reason: "Synthetic receipt check" });
const headers = { "Cache-Control": "private, no-store, max-age=0" };
const json = (value, status = 200, extra = {}) => Response.json(value, { status, headers: { ...headers, ...extra } });
const receipt = { permission: "operations", state: "ACTIVE", version: 1 };
const read = (response, input = command, signal = new AbortController().signal, expires = performance.now() + 10000) =>
  readOperatorPermissionReceipt(response, input, signal, expires);

test("only an exact current permission receipt confirms the presentation result", async () => {
  assert.equal(await read(json(receipt)), "confirmed");
  const terminal = { ...command, state: "REVOKED", expectedVersion: Number.MAX_SAFE_INTEGER - 1 };
  assert.equal(await read(json({ ...receipt, state: "REVOKED", version: Number.MAX_SAFE_INTEGER }), terminal), "confirmed");
  for (const value of [
    null, [], 1, {}, { ...receipt, extra: true }, { ...receipt, permission: "merchant" },
    { ...receipt, state: "REVOKED" }, { ...receipt, version: 2 }, { ...receipt, version: "1" },
  ]) assert.equal(await read(json(value)), "unknown");
  assert.equal(await read(json({ ...receipt, version: Number.MAX_SAFE_INTEGER }), { ...command, expectedVersion: Number.MAX_SAFE_INTEGER - 1 }), "unknown");
});

test("uncertain wire representation or lifetime never confirms a receipt", async () => {
  const raw = body => new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
  assert.equal(await read(raw('{"permission":"operations","state":"ACTIVE","version":1.0000000000000001}')), "unknown");
  assert.equal(await read(raw('{"permission":"operations","state":"ACTIVE","version":1,"version":1}')), "unknown");
  assert.equal(await read(json(receipt, 200, { "Cache-Control": "public" })), "unknown");
  assert.equal(await read(json(receipt, 200, { "Cache-Control": "no-store, public" })), "unknown");
  assert.equal(await read(new Response("{}", { headers })), "unknown");
  assert.equal(await read(raw(" ".repeat(4097))), "unknown");
  assert.equal(await read(json(receipt), command, new AbortController().signal, performance.now() - 1), "unknown");
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await read(json(receipt), command, cancelled.signal), "unknown");
  const redirected = json(receipt);
  Object.defineProperty(redirected, "redirected", { value: true });
  assert.equal(await read(redirected), "unknown");
  assert.equal(await read(json(receipt, 201)), "unknown");
});

test("only documented status and code pairs establish definitive presentation rejection", async () => {
  for (const [status, code, expected] of [
    [400, "INVALID_REQUEST", "invalid"], [401, "UNAUTHORIZED", "denied"],
    [403, "FORBIDDEN", "denied"], [404, "NOT_FOUND", "denied"], [409, "CONFLICT", "conflict"],
  ]) assert.equal(await read(json({ code }, status)), expected);
  for (const [status, value] of [
    [400, { code: "CONFLICT" }], [401, {}], [403, { code: "FORBIDDEN", extra: true }],
    [404, { code: "UNAUTHORIZED" }], [409, { code: "FORBIDDEN" }], [503, { code: "OWNER_UNAVAILABLE" }],
    [400, null], [400, []],
  ]) assert.equal(await read(json(value, status)), "unknown");
});

test("receipt framing rejects malformed bytes, ambiguous names, and wrong declared length", async () => {
  const media = { ...headers, "Content-Type": "application/json" };
  const bytes = new TextEncoder().encode(JSON.stringify(receipt));
  const cases = [
    new Response(Uint8Array.of(0xff), { headers: media }),
    new Response(Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes), { headers: media }),
    new Response(bytes, { headers: { "Content-Type": "application/json" } }),
    new Response(bytes, { headers: { ...media, "Content-Length": String(bytes.length + 1) } }),
    new Response('{"permission":"operations","state":"ACTIVE","version":1,"ver\\u0073ion":1}', { headers: media }),
    json({ permission: "operations", state: "ACTIVE", other: 1 }),
    json({ other: "INVALID_REQUEST" }, 400),
  ];
  for (const response of cases) {
    assert.equal(await read(response), "unknown");
    assert.equal(response.body.locked, false);
  }
});

test("a stalled or interrupted receipt releases its stream and never confirms", { timeout: 5000 }, async () => {
  const media = { ...headers, "Content-Type": "application/json" };
  for (const interrupted of [true, false]) {
    const controller = new AbortController();
    let cancelled = 0;
    const started = Promise.withResolvers();
    const response = new Response(new ReadableStream({
      start(stream) { stream.enqueue(new TextEncoder().encode(JSON.stringify(receipt))); },
      pull() { started.resolve(); },
      cancel() { cancelled++; },
    }), { headers: media });
    const result = read(response, command, controller.signal, performance.now() + (interrupted ? 3000 : 100));
    await started.promise;
    if (interrupted) controller.abort();
    assert.equal(await result, "unknown");
    assert.equal(cancelled, 1);
    assert.equal(response.body.locked, false);
  }
  const broken = new Response(new ReadableStream({
    pull(stream) { stream.error(new Error("Synthetic response interrupted")); },
  }), { headers: media });
  assert.equal(await read(broken), "unknown");
  assert.equal(broken.body.locked, false);
});

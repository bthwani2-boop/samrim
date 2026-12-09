import assert from "node:assert/strict";
import { test } from "node:test";
import { CaptainStandingError, captainStandingFrom, readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication } from "./index.ts";
import { fetchOwnerHeaders, readBoundedOwnerJSON } from "./owner-response.ts";

test("non-streaming owner response is refused before unbounded text consumption", async () => {
  let read = false;
  const response = {
    headers: new Headers(),
    text: async () => { read = true; return '{"valid":true}'; },
  };
  await assert.rejects(() => readBoundedOwnerJSON(response, 128, 256));
  assert.equal(read, false);
});

test("abandoned pending body read cancels and releases the reader", async () => {
  const abort = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({
    cancel() { cancelled = true; },
  });
  const result = readBoundedOwnerJSON(new Response(stream, { headers: { "Content-Type": "application/json" } }), 128, 256, abort.signal);
  abort.abort();
  let timer;
  try {
    await assert.rejects(Promise.race([result, new Promise(resolve => {
      timer = setTimeout(() => resolve("not cancelled"), 150);
    })]), /cancel|abort/i);
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  } finally {
    clearTimeout(timer);
    if (!stream.locked) void stream.cancel().catch(() => {});
  }
});

test("stream byte bounds are enforced before consuming the remaining data", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(257)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(() => readBoundedOwnerJSON(new Response(stream, { headers: { "Content-Type": "application/json" } }), 128, 256), /Oversized/);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test("shared owner decoder preserves UTF-8 and enforces independent byte and text limits without TextEncoder", async () => {
  const value = { name: "\u064a".repeat(2200) + "\u{1f600}" };
  const payload = JSON.stringify(value);
  const bytes = Buffer.from(payload, "utf8");
  assert.ok(payload.length < 4096 && bytes.byteLength > 4096);

  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  for (const representation of ["json", "private-json"]) {
    const response = (data) => new Response(new ReadableStream({
      start(controller) {
        for (const byte of data) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers });
    const oversized = response(bytes);
    const exact = response(bytes);
    const textOversized = response(bytes);
    const malformed = response(Buffer.from([0x22, 0xf0, 0x9f, 0x22]));
    const saved = globalThis.TextEncoder;
    try {
      globalThis.TextEncoder = undefined;
      await assert.rejects(readBoundedOwnerJSON(oversized, 4096, 4096, undefined, representation), /Oversized/);
      assert.deepEqual(await readBoundedOwnerJSON(exact, payload.length, bytes.byteLength, undefined, representation), value);
      await assert.rejects(readBoundedOwnerJSON(textOversized, payload.length - 1, bytes.byteLength, undefined, representation), /Oversized/);
      await assert.rejects(readBoundedOwnerJSON(malformed, 128, 256, undefined, representation));
    } finally {
      globalThis.TextEncoder = saved;
    }
    for (const reply of [oversized, exact, textOversized, malformed]) assert.equal(reply.body.locked, false);
  }
});

test("a stalled body has an absolute deadline and releases its reader", { timeout: 7000 }, async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    cancel() { cancelled = true; },
  });
  let timer;
  try {
    await assert.rejects(Promise.race([
      readBoundedOwnerJSON(new Response(stream, { headers: { "Content-Type": "application/json" } }), 128, 256),
      new Promise(resolve => { timer = setTimeout(() => resolve("no deadline"), 5500); }),
    ]), /deadline/i);
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  } finally {
    clearTimeout(timer);
    if (!stream.locked) void stream.cancel().catch(() => {});
  }
});

const bearer = Buffer.alloc(32, 7).toString("base64url");
const origin = "http://127.0.0.1:33222";
function abortingReply(t, abort, status = 200) {
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(controller) { abort.abort(); controller.close(); },
  }, { highWaterMark: 0 }), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }));
}
test("cart owner body cancellation preserves stale read classification", async t => {
  const { readCurrentCustomerCart } = await import("./customer-cart.ts");
  const abort = new AbortController();
  abortingReply(t, abort);
  await assert.rejects(readCurrentCustomerCart(origin, bearer, "store-1", "actor-1", abort.signal),
    { status: 0, code: "OWNER_RESPONSE_STALE" });
});
test("merchant standing owner body cancellation preserves stale classification", async t => {
  const { readMerchantDSHStanding } = await import("./merchant-standing.ts");
  const abort = new AbortController();
  abortingReply(t, abort);
  await assert.rejects(readMerchantDSHStanding(origin, bearer, abort.signal),
    { status: 0, code: "OWNER_RESPONSE_STALE" });
});
test("merchant registration body cancellation preserves read and write outcomes", async t => {
  const { readMerchantRegistrationOptions, registerMerchantStore } = await import("./merchant-registration.ts");
  const abort = new AbortController();
  abortingReply(t, abort);
  await assert.rejects(readMerchantRegistrationOptions(origin, bearer, abort.signal),
    { status: 0, code: "OWNER_RESPONSE_STALE" });
  t.mock.restoreAll();
  const write = new AbortController();
  abortingReply(t, write, 409);
  await assert.rejects(registerMerchantStore(origin, bearer, {
    operationId: "register-store-001", name: "Store One", cityId: "sanaa",
    relation: "MARKETPLACE", verticalId: "grocery", latitude: 15.3694,
    longitude: 44.191, policyVersion: 1, termsVersion: "merchant-terms-v1", acceptedTerms: true,
  }, write.signal), { status: 0, code: "OPERATION_RESULT_UNKNOWN" });
});

const registration = {
  operationId: "register-store-001", name: "Store One", cityId: "sanaa",
  relation: "MARKETPLACE", verticalId: "grocery", latitude: 15.3694,
  longitude: 44.191, policyVersion: 1, termsVersion: "merchant-terms-v1", acceptedTerms: true,
};
const interest = {
  name: "Test Captain", phone: "771234567", city: "Sanaa", district: "Test District",
  vehicleType: "MOTORCYCLE", plateRegistered: true, phoneType: "SMART", experienced: false,
};

async function ownerCalls() {
  const privateApi = await import("./private-owner-request.ts");
  const discovery = await import("./public-discovery.ts");
  const cart = await import("./customer-cart.ts");
  const captain = await import("./captain-standing.ts");
  const guest = await import("./captain-interest.ts");
  const merchant = await import("./merchant-standing.ts");
  const registrations = await import("./merchant-registration.ts");
  return [
    ["private read", s => privateApi.privateOwnerRequest(origin, "/v1/stores/store-1/availability", bearer, "GET", undefined, s), 200],
    ["private write", s => privateApi.privateOwnerRequest(origin, "/v1/stores/store-1/availability", bearer, "PATCH", {}, s), 200],
    ["discovery", s => discovery.getPublicStore(origin, "store-1", s), 200],
    ["cart", s => cart.readCurrentCustomerCart(origin, bearer, "store-1", "actor-1", s), 200],
    ["captain standing", s => captain.readApprovedCaptainStanding(origin, bearer, "captain", "actor-1", s), 200],
    ["guest interest", s => guest.submitCaptainInterest(origin, interest, s), 202],
    ["merchant standing", s => merchant.readMerchantDSHStanding(origin, bearer, s), 200],
    ["registration read", s => registrations.readMerchantRegistrationOptions(origin, bearer, s), 200],
    ["registration write", s => registrations.registerMerchantStore(origin, bearer, registration, s), 201],
  ];
}

test("all direct DSH transports discard an abandoned response before reading it", async t => {
  for (const [name, call, status] of await ownerCalls()) {
    await t.test(name, async child => {
      const abort = new AbortController();
      let cancelled = 0;
      const body = new ReadableStream({ cancel() { cancelled++; } });
      child.mock.method(globalThis, "fetch", async () => {
        abort.abort();
        return new Response(body, { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      });
      await assert.rejects(call(abort.signal), { code: /OWNER_RESPONSE_STALE|OPERATION_RESULT_UNKNOWN/ });
      assert.equal(cancelled, 1, "abandoned body must be cancelled");
      assert.equal(body.locked, false);
    });
  }
});

test("all direct DSH transports discard rejected success media without reading", async t => {
  for (const [name, call, status] of await ownerCalls()) {
    await t.test(name, async child => {
      let cancelled = 0;
      const body = new ReadableStream({ cancel() { cancelled++; } });
      child.mock.method(globalThis, "fetch", async () => new Response(body, {
        status, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
      }));
      await assert.rejects(call(new AbortController().signal), { code: /OWNER_RESPONSE_INVALID|OPERATION_RESULT_UNKNOWN/ });
      assert.equal(cancelled, 1, "rejected body must be cancelled");
      assert.equal(body.locked, false);
    });
  }
});

test("private DSH representations reject every noncanonical no-store value before reading", async t => {
  const invalid = [null, "public", "no-store-unsafe", "no-store=1",
    'extension="before,no-store,after"', 'extension="escaped\\",no-store,after"',
    "no-store, public", "no-store, no-store"];
  const calls = (await ownerCalls()).filter(([name]) => name !== "discovery");
  for (const [name, call, status] of calls) {
    await t.test(name, async child => {
      const expected = ["private write", "guest interest", "registration write"].includes(name)
        ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID";
      for (const cache of invalid) {
        let reads = 0, cancelled = 0;
        const body = new ReadableStream({
          pull(controller) { reads++; controller.close(); },
          cancel() { cancelled++; },
        }, { highWaterMark: 0 });
        const headers = { "Content-Type": "application/json" };
        if (cache !== null) headers["Cache-Control"] = cache;
        child.mock.method(globalThis, "fetch", async () => new Response(body, { status, headers }));
        await assert.rejects(call(new AbortController().signal), { status: 502, code: expected });
        assert.equal(reads, 0);
        assert.equal(cancelled, 1);
        assert.equal(body.locked, false);
        child.mock.restoreAll();
      }
    });
  }
});

test("private owner rejection metadata cannot assert a forged conflict code", async t => {
  const { privateOwnerRequest } = await import("./private-owner-request.ts");
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "STORE_AVAILABILITY_VERSION_CONFLICT" }, {
    status: 409, headers: { "Cache-Control": 'extension="before,no-store,after"' },
  }));
  await assert.rejects(privateOwnerRequest(origin, "/v1/stores/store-1/availability", bearer, "PATCH", {}),
    { status: 502, code: "OPERATION_RESULT_UNKNOWN" });
});

test("only actionable rejection documents may acquire an owner response body", async t => {
  for (const [name, call] of await ownerCalls()) {
    const write = ["private write", "registration write", "guest interest"].includes(name);
    const cases = name === "discovery"
      ? [[404, 404, "NOT_FOUND"], [418, 418, "OWNER_READ_FAILED"]]
      : name === "guest interest"
        ? [[403, 403, "OPERATION_RESULT_UNKNOWN"], [500, 500, "OPERATION_RESULT_UNKNOWN"]]
        : write
          ? [[418, 502, "OPERATION_RESULT_UNKNOWN"], ...[500, 503, 504].map(status => [status, status, "OPERATION_RESULT_UNKNOWN"])]
          : [[418, name === "registration read" ? 418 : 502,
            name === "registration read" ? "OWNER_UNAVAILABLE" : "OWNER_RESPONSE_INVALID"]];
    await t.test(name, async child => {
      for (const [status, expectedStatus, code] of cases) {
        let reads = 0, cancelled = 0, dispatched = 0;
        const body = new ReadableStream({
          pull(controller) { reads++; controller.close(); },
          cancel() { cancelled++; return new Promise(() => {}); },
        }, { highWaterMark: 0 });
        child.mock.method(globalThis, "fetch", async () => {
          dispatched++;
          return new Response(body, { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
        });
        await assert.rejects(call(new AbortController().signal), { status: expectedStatus, code });
        assert.equal(dispatched, 1);
        assert.equal(reads, 0, "an unactionable error receipt must never be read");
        assert.equal(cancelled, 1);
        assert.equal(body.locked, false);
        child.mock.restoreAll();
      }
    });
  }
});

test("actionable private rejection receipts retain bounded reading, exact refusal and cancellation", async t => {
  const expected = {
    cart: ["error", "UNAUTHORIZED_OR_OWNER_UNAVAILABLE", "UNAUTHORIZED"],
    "captain standing": ["error", "FORBIDDEN", "FORBIDDEN"],
    "merchant standing": ["code", "STORE_OPERATION_FORBIDDEN", "STORE_ACCESS_DENIED"],
  };
  for (const [name, call] of (await ownerCalls()).filter(([name]) => Object.hasOwn(expected, name))) {
    await t.test(name, async child => {
      const [field, wireCode, presentedCode] = expected[name];
      child.mock.method(globalThis, "fetch", async () => Response.json({ [field]: wireCode }, {
        status: 403, headers: { "Cache-Control": "no-store" },
      }));
      await assert.rejects(call(new AbortController().signal), { status: 403, code: presentedCode });
      child.mock.restoreAll();
      const caller = new AbortController();
      let reads = 0, cancelled = 0;
      const body = new ReadableStream({
        pull() { reads++; caller.abort(); },
        cancel() { cancelled++; return new Promise(() => {}); },
      }, { highWaterMark: 0 });
      child.mock.method(globalThis, "fetch", async () => new Response(body, {
        status: 403, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      }));
      await assert.rejects(call(caller.signal), { status: 0, code: "OWNER_RESPONSE_STALE" });
      assert.equal(reads, 1);
      assert.equal(cancelled, 1);
      assert.equal(body.locked, false);
      child.mock.restoreAll();
      child.mock.method(globalThis, "fetch", async () => Response.json({ [field]: "FORGED_REFUSAL" }, {
        status: 403, headers: { "Cache-Control": "no-store" },
      }));
      await assert.rejects(call(new AbortController().signal), { status: 502, code: "OWNER_RESPONSE_INVALID" });
    });
  }
});

test("real loopback HTTP releases irrelevant or inadmissible bodies and retains actionable rejection evidence", { timeout: 5000 }, async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { privateOwnerRequest } = await import("./private-owner-request.ts");
  const abandoned = [
    { method: "GET", status: 200, media: "text/plain", expectedStatus: 502, code: "OWNER_RESPONSE_INVALID" },
    { method: "GET", status: 418, media: "application/json", expectedStatus: 502, code: "OWNER_RESPONSE_INVALID" },
    { method: "PATCH", status: 503, media: "application/json", expectedStatus: 503, code: "OPERATION_RESULT_UNKNOWN" },
  ].map(entry => ({ ...entry, disconnected: Promise.withResolvers() }));
  const requests = [];
  const server = createServer((request, response) => {
    const position = requests.length;
    requests.push(request.method);
    const entry = abandoned[position];
    request.resume();
    if (entry) {
      response.once("close", entry.disconnected.resolve);
      response.writeHead(entry.status, { "Content-Type": entry.media, "Cache-Control": "no-store" });
      response.write("intentionally unfinished owner body");
      return;
    }
    const conflict = position === abandoned.length;
    response.writeHead(conflict ? 409 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(conflict ? '{"code":"STORE_AVAILABILITY_VERSION_CONFLICT"}' : '{"recovered":true}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let watchdog;
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    const invoke = method => privateOwnerRequest(base, "/v1/stores/store-a/availability", bearer, method,
      method === "PATCH" ? {} : undefined);
    for (const entry of abandoned) {
      await assert.rejects(invoke(entry.method), { status: entry.expectedStatus, code: entry.code });
      const timeout = new Promise(resolve => { watchdog = setTimeout(() => resolve(false), 1500); });
      assert.notEqual(await Promise.race([entry.disconnected.promise, timeout]), false, "socket remained open after rejected body");
      clearTimeout(watchdog);
    }
    await assert.rejects(invoke("PATCH"), { status: 409, code: "STORE_AVAILABILITY_VERSION_CONFLICT" });
    assert.deepEqual(await invoke("GET"), { recovered: true });
    assert.deepEqual(requests, ["GET", "GET", "PATCH", "PATCH", "GET"]);
  } finally {
    clearTimeout(watchdog);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("cleanup cannot replace an authoritative response outcome even when native accessors throw", async () => {
  const { consumeOwnerResponse } = await import("./owner-response.ts");
  const denial = new Error("authoritative owner denial");
  const response = { get bodyUsed() { throw new Error("native body state unavailable"); } };
  await assert.rejects(consumeOwnerResponse(response, async () => { throw denial; }), error => error === denial);
  assert.equal(await consumeOwnerResponse(response, async () => "accepted"), "accepted");
});

test("reader cancellation sync exceptions and asynchronous rejections retain the original byte rejection", async () => {
  for (const cancel of [
    () => { throw new Error("native synchronous cleanup failure"); },
    () => Promise.reject(new Error("native asynchronous cleanup failure")),
    () => new Promise(() => {}),
  ]) {
    let released = false;
    let cancelled = 0;
    const reader = {
      read: async () => ({ done: false, value: new Uint8Array(257) }),
      cancel() { cancelled++; return cancel(); },
      releaseLock() { released = true; },
    };
    const response = { headers: new Headers({ "Content-Type": "application/json" }), body: { getReader: () => reader } };
    await assert.rejects(readBoundedOwnerJSON(response, 128, 256), /Oversized DSH owner reply/);
    assert.equal(cancelled, 1);
    assert.equal(released, true);
  }
});

test("unread response cancellation is best effort and never waits for cleanup", async () => {
  const { consumeOwnerResponse } = await import("./owner-response.ts");
  for (const cancel of [
    () => { throw new Error("native synchronous cleanup failure"); },
    () => Promise.reject(new Error("native asynchronous cleanup failure")),
    () => new Promise(() => {}),
  ]) {
    let cancelled = 0;
    const response = { bodyUsed: false, body: { locked: false, cancel() { cancelled++; return cancel(); } } };
    const denial = new Error("owner denied");
    await assert.rejects(consumeOwnerResponse(response, async () => { throw denial; }), error => error === denial);
    assert.equal(cancelled, 1);
  }
});

test("pre-aborted and unadmitted response bodies are discarded without reader acquisition", async () => {
  const caller = new AbortController();
  caller.abort();
  let cancelled = 0;
  let acquired = 0;
  const body = {
    locked: false,
    getReader() { acquired++; throw new Error("must not read"); },
    async cancel() { cancelled++; },
  };
  await assert.rejects(readBoundedOwnerJSON({ headers: new Headers(), body }, 128, 256, caller.signal), /cancelled/);
  await assert.rejects(readBoundedOwnerJSON({ headers: new Headers({ "Content-Type": "application/json", "Content-Length": "invalid" }), body }, 128, 256), /invalid/);
  assert.equal(acquired, 0);
  assert.equal(cancelled, 2);
});

test("abort during native reader acquisition still releases ownership", async () => {
  const caller = new AbortController();
  let cancelled = 0;
  let released = false;
  const response = {
    headers: new Headers({ "Content-Type": "application/json" }),
    body: {
      getReader() {
        caller.abort();
        return {
          read: () => new Promise(() => {}),
          async cancel() { cancelled++; },
          releaseLock() { released = true; },
        };
      },
    },
  };
  await assert.rejects(readBoundedOwnerJSON(response, 128, 256, caller.signal), /cancelled/);
  assert.equal(cancelled, 1);
  assert.equal(released, true);
});

test("cleanup never acquires a locked or already-consumed body", async () => {
  const { consumeOwnerResponse } = await import("./owner-response.ts");
  let cancelled = 0;
  for (const response of [
    { bodyUsed: true, get body() { throw new Error("body already owned"); } },
    { bodyUsed: false, body: { locked: true, async cancel() { cancelled++; } } },
    { bodyUsed: false, body: null },
  ]) {
    assert.equal(await consumeOwnerResponse(response, async () => 42), 42);
  }
  assert.equal(cancelled, 0);
});

test("all DSH transports release cancelled header waits and discard late replies", async t => {
  for (const [name, call, status] of await ownerCalls()) {
    await t.test(name, async child => {
      const caller = new AbortController();
      const started = Promise.withResolvers();
      let deliver, cancelled = 0, calls = 0;
      child.mock.method(globalThis, "fetch", () => {
        calls++;
        started.resolve();
        return new Promise(resolve => { deliver = resolve; });
      });
      const pending = call(caller.signal).then(() => "SUCCESS", error => error.code ?? error.name);
      await started.promise;
      caller.abort();
      let timer;
      try {
        const result = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve("STALLED"), 150); })]);
        assert.match(result, /OWNER_RESPONSE_STALE|OPERATION_RESULT_UNKNOWN/);
      } finally {
        clearTimeout(timer);
        deliver(new Response(new ReadableStream({ cancel() { cancelled++; } }), {
          status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        }));
        await pending;
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, 1);
      assert.equal(calls, 1);
    });
  }
});

test("DSH header deadline aborts the transport without caller cancellation or retry", async t => {
  const { privateOwnerRequest } = await import("./private-owner-request.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const caller = new AbortController();
  let signal, calls = 0, deliver;
  t.mock.method(globalThis, "fetch", (_url, init) => {
    signal = init.signal;
    calls++;
    return new Promise(resolve => { deliver = resolve; });
  });
  const result = privateOwnerRequest(origin, "/v1/stores/store-a/availability", bearer, "PATCH", {}, caller.signal)
    .then(() => "SUCCESS", error => error.code);
  t.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(signal.aborted, true);
    assert.equal(caller.signal.aborted, false);
    assert.equal(await result, "OPERATION_RESULT_UNKNOWN");
    assert.equal(calls, 1);
  } finally {
    deliver(Response.json({ result: true }, { headers: { "Cache-Control": "no-store" } }));
    await result;
  }
});

test("native synchronous transport rejection during cancellation remains classified", async t => {
  const { privateOwnerRequest } = await import("./private-owner-request.ts");
  const caller = new AbortController();
  t.mock.method(globalThis, "fetch", () => {
    caller.abort();
    throw new Error("native synchronous cancellation");
  });
  await assert.rejects(privateOwnerRequest(origin, "/v1/stores/store-a/availability", bearer, "GET", undefined, caller.signal),
    { code: "OWNER_RESPONSE_STALE" });
});

test("header handoff cannot revive a caller cancelled before delivery", async t => {
  const { fetchOwnerHeaders } = await import("./owner-response.ts");
  const caller = new AbortController();
  let cancelled = 0;
  t.mock.method(globalThis, "fetch", () => {
    const pending = Promise.resolve(new Response(new ReadableStream({ cancel() { cancelled++; } })));
    queueMicrotask(() => queueMicrotask(() => caller.abort()));
    return pending;
  });
  await assert.rejects(fetchOwnerHeaders(origin, { signal: caller.signal }), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(cancelled, 1);
});

test("real loopback HTTP header cancellation closes the request and allows recovery", { timeout: 5000 }, async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { privateOwnerRequest } = await import("./private-owner-request.ts");
  const first = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    if (requests === 1) {
      response.once("close", closed.resolve);
      first.resolve();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end('{"recovered":true}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const caller = new AbortController();
  let watchdog;
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    const pending = assert.rejects(privateOwnerRequest(base, "/v1/stores/store-a/availability", bearer, "GET", undefined, caller.signal),
      { code: "OWNER_RESPONSE_STALE" });
    await first.promise;
    caller.abort();
    await pending;
    const timeout = new Promise(resolve => { watchdog = setTimeout(() => resolve(false), 1500); });
    assert.notEqual(await Promise.race([closed.promise, timeout]), false);
    assert.deepEqual(await privateOwnerRequest(base, "/v1/stores/store-a/availability", bearer, "GET"), { recovered: true });
    assert.equal(requests, 2);
  } finally {
    clearTimeout(watchdog);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("Captain standing accepts only DSH-approved owner record for exact actor", () => {
  const owner = { actorId: "captain-17", status: "APPROVED", version: 2 };
  assert.equal(captainStandingFrom(owner, "captain-17").status, "APPROVED");
  for (const forged of [
    { ...owner, actorId: "someone-else" },
    { ...owner, status: "PENDING" },
    { ...owner, status: "SUSPENDED" },
    { ...owner, version: 0 },
    { ...owner, anotherField: true },
    { ...owner, actorId: "captain-17\n" },
    null,
  ]) assert.throws(() => captainStandingFrom(forged, "captain-17"));
});

const actor = "captain-synthetic";
const standing = { actorId: actor, status: "PENDING", version: 1 };
function ownerResponse(body = standing, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
async function expectCode(call, code, status) {
  await assert.rejects(call, error => error instanceof CaptainStandingError &&
    error.code === code && error.status === status);
}

test("Captain POST network loss after owner commit is unknown, never a definite denial", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls++;
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    throw new Error("connection lost after DSH commit");
  });
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", 0);
  assert.equal(calls, 1, "no automatic second POST after uncertainty");
});

test("Captain POST 503/500 and lost owner response are unknown, GET failure stays unavailable", async t => {
  let failStatus = 503;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return ownerResponse({ error: "OWNER_UNAVAILABLE" }, failStatus);
  });
  for (failStatus of [500, 503, 504]) {
    await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", failStatus);
  }
  await expectCode(() => readApprovedCaptainStanding(origin, bearer, "customer", actor),
    "OWNER_UNAVAILABLE", 503);
  assert.equal(calls, 4, "reads and writes never retry automatically");
});

test("Captain POST cannot call a malformed or stale successful reply an uncommitted failure", async t => {
  let response = ownerResponse();
  t.mock.method(globalThis, "fetch", async () => response);
  for (const payload of [
    { ...standing, actorId: "another-captain" },
    { ...standing, status: "SUSPENDED" },
    { ...standing, version: 0 },
    { ...standing, privateField: true },
    null,
  ]) {
    response = ownerResponse(payload);
    await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", 502);
  }
  response = ownerResponse(standing, 200, { "Cache-Control": "public" });
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", 502);
  response = new Response("not-json", { status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", 502);
});

test("Captain POST response body failure and cancellation after dispatch are unknown", async t => {
  let bodyError = false;
  let transportCancelled = false;
  let controller;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    if (bodyError) {
      return new Response(new ReadableStream({
        pull(stream) { stream.error(new Error("connection closed during reply")); },
      }, { highWaterMark: 0 }), { status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    controller.abort();
    transportCancelled = options.signal.aborted;
    return ownerResponse();
  });
  controller = new AbortController();
  await expectCode(() => requestCaptainApplication(origin, bearer, actor, controller.signal),
    "OPERATION_RESULT_UNKNOWN", 0);
  assert.equal(transportCancelled, true);
  bodyError = true;
  await expectCode(() => requestCaptainApplication(origin, bearer, actor),
    "OPERATION_RESULT_UNKNOWN", 502);
});

test("DSH confirmed rejection stays a rejection, confirmed PENDING/APPROVED stays a valid application", async t => {
  let response = ownerResponse();
  t.mock.method(globalThis, "fetch", async () => response);
  response = ownerResponse({ error: "UNAUTHORIZED" }, 401);
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "UNAUTHORIZED", 401);
  response = ownerResponse({ error: "CAPTAIN_NOT_ELIGIBLE" }, 403);
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "CAPTAIN_NOT_ELIGIBLE", 403);
  response = ownerResponse();
  assert.equal(await requestCaptainApplication(origin, bearer, actor), "PENDING");
  response = ownerResponse({ ...standing, status: "APPROVED", version: 2 });
  assert.equal(await requestCaptainApplication(origin, bearer, actor), "APPROVED");
});

test("Captain eligibility admits only exact owner rejection evidence before application", async t => {
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  const read = () => readApprovedCaptainStanding(origin, bearer, "customer", actor);
  for (const [status, body, headers] of [
    [403, {}, {}],
    [403, { error: "CAPTAIN_NOT_ELIGIBLE", actorId: actor }, {}],
    [403, { error: "CAPTAIN_NOT_ELIGIBLE" }, { "Cache-Control": "public" }],
    [401, { error: "CAPTAIN_NOT_ELIGIBLE" }, {}],
    [404, { error: "NOT_FOUND" }, {}],
  ]) {
    response = ownerResponse(body, status, headers);
    await expectCode(read, "OWNER_RESPONSE_INVALID", 502);
  }
  response = ownerResponse({ error: "FORBIDDEN" }, 403);
  await expectCode(read, "FORBIDDEN", 403);
  response = ownerResponse({ error: "CAPTAIN_NOT_ELIGIBLE" }, 403);
  await expectCode(read, "CAPTAIN_NOT_ELIGIBLE", 403);
  response = ownerResponse({ error: "UNAUTHORIZED" }, 401);
  await expectCode(read, "UNAUTHORIZED", 401);
});

test("a failing GET does not inherit POST unknown-outcome classification", async t => {
  t.mock.method(globalThis, "fetch", async () => ownerResponse({ ...standing, status: "PENDING" }));
  await expectCode(() => readApprovedCaptainStanding(origin, bearer, "customer", actor),
    "OWNER_RESPONSE_INVALID", 502);
});

test("Customer readback is a no-write, actor-scoped GET and never self-grants Captain", async t => {
  let response = ownerResponse();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: new URL(url), options });
    return response;
  });
  assert.equal(await readCaptainApplication(origin, bearer, actor), "PENDING");
  response = ownerResponse({ ...standing, status: "APPROVED", version: 3 });
  assert.equal(await readCaptainApplication(origin, bearer, actor), "APPROVED");
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.url.pathname === "/v1/actors/me/captain-application" &&
    call.options.method === "GET" && call.options.credentials === "omit"));
  response = ownerResponse({ ...standing, actorId: "different-customer" });
  await expectCode(() => readCaptainApplication(origin, bearer, actor), "OWNER_RESPONSE_INVALID", 502);
  response = ownerResponse({ ...standing, status: "SUSPENDED" });
  await expectCode(() => readCaptainApplication(origin, bearer, actor), "OWNER_RESPONSE_INVALID", 502);
  response = ownerResponse({ error: "CAPTAIN_NOT_ELIGIBLE" }, 403);
  await expectCode(() => readCaptainApplication(origin, bearer, actor), "CAPTAIN_NOT_ELIGIBLE", 403);
});



test("Captain cancellation during response body never turns an uncertain POST into success", async t => {
  const controller = new AbortController();
  abortingReply(t, controller);
  await expectCode(() => requestCaptainApplication(origin, bearer, actor, controller.signal),
    "OPERATION_RESULT_UNKNOWN", 0);
  assert.equal(globalThis.fetch.mock.callCount(), 1, "a stale response must not trigger a second POST");
});

test("Captain cancellation during GET body yields a stale read, never approved access", async t => {
  const controller = new AbortController();
  abortingReply(t, controller);
  await expectCode(() => readApprovedCaptainStanding(origin, bearer, "captain", actor, controller.signal),
    "OWNER_RESPONSE_STALE", 0);
});

test("Captain POST rejects a streamed oversized owner reply without consuming the entire body", async t => {
  let pulls = 0;
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      if (pulls <= 30) controller.enqueue(new Uint8Array(2048).fill(65));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }), { status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }));
  await expectCode(() => requestCaptainApplication(origin, bearer, actor),
    "OPERATION_RESULT_UNKNOWN", 502);
  assert.ok(pulls <= 5, `owner body must stop near 4096 bytes rather than consuming ${pulls} chunks`);
  assert.equal(cancelled, true, "oversized owner reply must cancel its stream");
});

test("Captain GET refuses advertised oversized owner response before reading private data", async t => {
  let textCalled = false;
  t.mock.method(globalThis, "fetch", async () => ({
    status: 200, ok: true,
    headers: new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store",
      "Content-Length": "999999" }),
    body: { cancel: async () => {} },
    text: async () => { textCalled = true; return JSON.stringify(standing); },
  }));
  await expectCode(() => readCaptainApplication(origin, bearer, actor),
    "OWNER_RESPONSE_INVALID", 502);
  assert.equal(textCalled, false, "declared oversize must be rejected before body read");
});

test("Captain Native streaming transport remains available without a global TextEncoder", async t => {
  const valid = ownerResponse();
  t.mock.method(globalThis, "fetch", async () => valid);
  const saved = globalThis.TextEncoder;
  try {
    globalThis.TextEncoder = undefined;
    assert.equal(await requestCaptainApplication(origin, bearer, actor), "PENDING");
  } finally {
    globalThis.TextEncoder = saved;
  }
});

test("Captain refuses a text-only bridge without consuming a private body", async t => {
  let consumed = false;
  t.mock.method(globalThis, "fetch", async () => ({
    status: 200, ok: true,
    headers: new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" }),
    text: async () => { consumed = true; return JSON.stringify(standing); },
  }));
  await expectCode(() => requestCaptainApplication(origin, bearer, actor),
    "OPERATION_RESULT_UNKNOWN", 502);
  assert.equal(consumed, false);
});

test("Captain POST treats invalid streamed UTF-8 as unknown while GET refuses the read", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(new Uint8Array([0xff, 0xfe]), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }));
  await expectCode(() => requestCaptainApplication(origin, bearer, actor),
    "OPERATION_RESULT_UNKNOWN", 502);
  await expectCode(() => readCaptainApplication(origin, bearer, actor),
    "OWNER_RESPONSE_INVALID", 502);
});

test("Captain refuses unrecognized runtime roles before dispatch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => ownerResponse({ ...standing, status: "APPROVED" }));
  for (const role of ["operator", undefined, null, { toString: () => "captain" }]) {
    await expectCode(() => readApprovedCaptainStanding(origin, bearer, role, actor), "INVALID_REQUEST", 400);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("Captain never coerces credentials or dispatches without primitive actor context", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => ownerResponse());
  let coercions = 0;
  const credential = { toString() { coercions++; return bearer; } };
  const operations = [
    (token, expected) => readApprovedCaptainStanding(origin, token, "captain", expected),
    (token, expected) => readApprovedCaptainStanding(origin, token, "customer", expected),
    (token, expected) => readCaptainApplication(origin, token, expected),
    (token, expected) => requestCaptainApplication(origin, token, expected),
  ];
  for (const call of operations) {
    for (const token of [credential, [bearer], null, undefined, "invalid"]) {
      await expectCode(() => call(token, actor), "UNAUTHORIZED", 401);
    }
    for (const expected of [undefined, null, "", 123, { toString: () => actor }]) {
      await expectCode(() => call(bearer, expected), "INVALID_REQUEST", 400);
    }
  }
  assert.equal(coercions, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("UTF-8 wire bounds equal native byte length across Unicode encoding boundaries", async () => {
  const { utf8Within } = await import("./wire-values.ts");
  for (const value of ["", "\u0000", "\u007f", "\u0080", "\u07ff", "\u0800", "\ufffd", "\u{10000}", "\u{10ffff}", "a\u0639\u0800\u{1f600}".repeat(128)]) {
    const bytes = Buffer.byteLength(value, "utf8");
    assert.equal(utf8Within(value, bytes), true);
    if (bytes > 0) assert.equal(utf8Within(value, bytes - 1), false);
  }
  for (const value of ["\ud800", "\udfff", "a\ud800b"]) assert.equal(utf8Within(value, 128), false);
});

test("Captain actor representations match the DSH owner without TextEncoder", async t => {
  const { isIdentityActorId } = await import("@bthwani/identity");
  const { isCaptainStandingActorId } = await import("./wire-values.ts");
  const rejected = ["a ", " a", "a\u0001b", "\u0085a", "\u0639".repeat(65), "\u{1f600}".repeat(33), "\ud800"];
  const admitted = ["actor-a", "\uFEFFa", "\u0639".repeat(64), "\u{1f600}".repeat(32), "\uFFFD"];
  let dispatched = 0;
  t.mock.method(globalThis, "fetch", async () => { dispatched++; return ownerResponse(); });
  const saved = globalThis.TextEncoder;
  try {
    globalThis.TextEncoder = undefined;
    for (const id of rejected) {
      assert.equal(isIdentityActorId(id), false, "shared actor");
      assert.equal(isCaptainStandingActorId(id), false, "operator actor");
      assert.throws(() => captainStandingFrom({actorId:id,status:"APPROVED",version:1}, id), CaptainStandingError);
      for (const call of [
        () => readApprovedCaptainStanding(origin,bearer,"captain",id),
        () => readApprovedCaptainStanding(origin,bearer,"customer",id),
        () => readCaptainApplication(origin,bearer,id),
        () => requestCaptainApplication(origin,bearer,id),
      ]) await expectCode(call,"INVALID_REQUEST",400);
    }
    for (const id of admitted) {
      assert.equal(isIdentityActorId(id), true, "shared actor");
      assert.equal(isCaptainStandingActorId(id), true, "operator actor");
      assert.equal(captainStandingFrom({actorId:id,status:"APPROVED",version:1}, id).actorId,id);
    }
    for (const id of [".","..","a/b","a\\b"]) assert.equal(isCaptainStandingActorId(id),false);
    assert.equal(dispatched,0);
  } finally {
    globalThis.TextEncoder = saved;
  }
});

test("Operator Captain reads honor caller cancellation before dispatch and preserve a live scoped read", async t => {
  const { getOperatorCaptainStanding, listOperatorCaptainStandings } = await import("./operator-captains.ts");
  const item = { actorId: actor, status: "PENDING", version: 1 };
  const fetch = t.mock.method(globalThis, "fetch", async url => ownerResponse(
    new URL(url).pathname.endsWith("/standing") ? item : { items: [item] },
  ));
  const cancelled = AbortSignal.abort();
  await assert.rejects(listOperatorCaptainStandings(origin, bearer, { signal: cancelled }), { status: 0, code: "OWNER_RESPONSE_STALE" });
  await assert.rejects(getOperatorCaptainStanding(origin, actor, bearer, cancelled), { status: 0, code: "OWNER_RESPONSE_STALE" });
  assert.equal(fetch.mock.callCount(), 0);
  const live = new AbortController().signal;
  assert.deepEqual(await getOperatorCaptainStanding(origin, actor, bearer, live), item);
  assert.deepEqual(await listOperatorCaptainStandings(origin, bearer, { signal: live }), { items: [item] });
  assert.equal(fetch.mock.callCount(), 2);
});

test("Captain selects exact generated owner operations for valid primitive context", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([new URL(url).pathname, options.method, options.headers.Authorization, options.body, options.headers["Content-Type"]]);
    return ownerResponse({ ...standing, status: "APPROVED" });
  });
  for (const role of ["customer", "captain"]) {
    assert.deepEqual(await readApprovedCaptainStanding(origin, bearer, role, actor), { ...standing, status: "APPROVED" });
  }
  assert.equal(await readCaptainApplication(origin, bearer, actor), "APPROVED");
  assert.equal(await requestCaptainApplication(origin, bearer, actor), "APPROVED");
  assert.deepEqual(calls, [
    ["/v1/actors/me/captain-eligibility", "GET", "Bearer " + bearer, undefined, undefined],
    ["/v1/captains/me/standing", "GET", "Bearer " + bearer, undefined, undefined],
    ["/v1/actors/me/captain-application", "GET", "Bearer " + bearer, undefined, undefined],
    ["/v1/actors/me/captain-application", "POST", "Bearer " + bearer, undefined, undefined],
  ]);
});

test("Captain exact projection never accepts an empty actor or inherited owner fields", () => {
  assert.throws(() => captainStandingFrom({ actorId: "", status: "APPROVED", version: 1 }, ""), CaptainStandingError);
  const inherited = Object.assign(Object.create({ actorId: actor }), { status: "APPROVED", version: 1, extra: true });
  assert.throws(() => captainStandingFrom(inherited, actor), CaptainStandingError);
});

test("Captain distinguishes nonstandard owner statuses and network failure for reads and mutations", async t => {
  let response;
  let offline = false;
  t.mock.method(globalThis, "fetch", async () => {
    if (offline) throw new Error("disconnected");
    return response;
  });
  for (const status of [400, 404, 401, 403]) {
    response = ownerResponse({}, status);
    await expectCode(() => readCaptainApplication(origin, bearer, actor), "OWNER_RESPONSE_INVALID", 502);
    response = ownerResponse({}, status);
    await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", 502);
  }
  response = ownerResponse({ error: "NOT_FOUND" }, 404);
  await expectCode(() => readCaptainApplication(origin, bearer, actor), "NOT_FOUND", 404);
  response = ownerResponse({ error: "NOT_FOUND" }, 404);
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", 502);
  response = ownerResponse({ error: "INVALID_REQUEST" }, 400);
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "INVALID_REQUEST", 400);
  response = ownerResponse(standing, 201);
  await expectCode(() => readCaptainApplication(origin, bearer, actor), "OWNER_RESPONSE_INVALID", 502);
  response = ownerResponse(standing, 201);
  await expectCode(() => requestCaptainApplication(origin, bearer, actor), "OPERATION_RESULT_UNKNOWN", 502);
  offline = true;
  await expectCode(() => readCaptainApplication(origin, bearer, actor), "OWNER_NETWORK_UNAVAILABLE", 0);
});

test("Captain projection rejects nonrecords and every malformed version representation", () => {
  for (const value of [null, 1, [], { ...standing, status: "APPROVED", version: "1" },
    { ...standing, status: "APPROVED", version: 1.5 },
    { ...standing, status: "APPROVED", version: Number.MAX_SAFE_INTEGER + 1 },
    { ...standing, status: "APPROVED", version: 0 }]) {
    assert.throws(() => captainStandingFrom(value, actor), CaptainStandingError);
  }
});


test("DSH bounded JSON preserves exact integer wire values and rejects duplicate members without losing legitimate decimal evidence", async () => {
  const read = raw => readBoundedOwnerJSON(new Response(raw, { headers: { "Content-Type": "application/json" } }), 4096, 4096);
  for (const [raw, expected] of [
    ['{"version":2}', { version: 2 }],
    ['{"version":2.00e0,"priceYer":9.007199254740991e15}', { version: 2, priceYer: Number.MAX_SAFE_INTEGER }],
    ['{"version":200e-2,"items":[{"version":3}],"text":"\\"version\\":2.00000000000000001"}', { version: 2, items: [{ version: 3 }], text: '"version":2.00000000000000001' }],
    ['{"latitude":15.3694,"longitude":44.191,"version":2,"evidence":{"distanceMetres":125.625},"distanceFeeEstimate":{"distanceMetres":126}}', { latitude: 15.3694, longitude: 44.191, version: 2, evidence: { distanceMetres: 125.625 }, distanceFeeEstimate: { distanceMetres: 126 } }],
    ['{"version":0e-999999,"other":-0}', { version: 0, other: -0 }],
  ]) assert.deepEqual(await read(raw), expected, raw);
  for (const raw of [
    '{"version":2.00000000000000001}',
    '{"version":1e-999999}',
    '{"evidence":[{"distanceMetres":1.25}]}',
    '{"latitude":[1.25]}',
    '{"version":9007199254740992}',
    '{"version":1.5}',
    '{"version":1e999999}',
    '{"distanceFeeEstimate":{"distanceMetres":126.00000000000000001}}',
    '{"distanceMetres":126.00000000000000001}',
    '{"evidence":{"distanceMetres":1e999999}}',
    '{"version":1,"version":2}',
    '{"version":1,"\\u0076ersion":2}',
    '{"items":[{"version":1,"version":2}]}',
  ]) await assert.rejects(read(raw), undefined, raw);
});

test("DSH actual private HTTP wire admission preserves read rejection and unknown mutation outcomes", async t => {
  const { createServer } = await import("node:http");
  const { privateOwnerRequest } = await import("./private-owner-request.ts");
  let raw = '{"version":2.00000000000000001}';
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(raw);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port;
  await assert.rejects(privateOwnerRequest(url, "/v1/stores/store-a/availability", bearer, "GET"), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  await assert.rejects(privateOwnerRequest(url, "/v1/stores/store-a/availability", bearer, "PATCH", {}), { status: 502, code: "OPERATION_RESULT_UNKNOWN" });
  raw = '{"version":200e-2,"evidence":{"distanceMetres":125.625}}';
  assert.deepEqual(await privateOwnerRequest(url, "/v1/stores/store-a/availability", bearer, "GET"), { version: 2, evidence: { distanceMetres: 125.625 } });
});

test("bounded owner decoder checks unencoded declared octets without confusing decoded content encoding", async () => {
  const payload = '{"name":"\u064a"}';
  const exact = String(Buffer.byteLength(payload));
  const read = (headers) => readBoundedOwnerJSON(new Response(payload, { headers: { "Content-Type": "application/json", ...headers } }), 128, 256);
  assert.deepEqual(await read({ "Content-Length": exact }), { name: "\u064a" });
  assert.deepEqual(await read({ "Content-Length": exact, "Content-Encoding": "identity" }), { name: "\u064a" });
  await assert.rejects(read({ "Content-Length": String(payload.length) }), /length/i);
  await assert.rejects(read({ "Content-Length": String(Number(exact) + 1) }), /length/i);
  await assert.rejects(read({ "Content-Length": exact, "Transfer-Encoding": "chunked" }), /length|framing/i);
  assert.deepEqual(await read({ "Content-Length": "40", "Content-Encoding": "gzip" }), { name: "\u064a" });
  assert.deepEqual(await read({ "Transfer-Encoding": "chunked" }), { name: "\u064a" });
});

test("DSH JSON admission rejects incompatible representation metadata and leading BOM", async () => {
  for (const representation of ["json", "private-json"]) {
    for (const [raw, extra] of [
      ['\ufeff{"ok":true}', {}],
      ['{"ok":true}', {"Content-Type":"application/json; charset=latin1"}],
      ['{"ok":true}', {"Content-Type":"application/json; charset=utf-8; charset=utf-8"}],
      ['{"ok":true}', {"Content-Type":"text/plain"}],
      ['{"ok":true}', {"Transfer-Encoding":"gzip, chunked"}],
      ['{"ok":true}', {"Content-Encoding":"unknown"}],
      ['{"ok":true}', {"Content-Length":"0"}],
    ]) {
      const reply = new Response(raw, {headers: {"Cache-Control":"no-store","Content-Type":"application/json", ...extra}});
      await assert.rejects(readBoundedOwnerJSON(reply, 128, 256, undefined, representation), undefined, JSON.stringify(extra)+raw);
      assert.equal(reply.body.locked, false);
    }
    for (const extra of [{}, {"Content-Type":"Application/JSON; charset=\"UTF-8\""}, {"Transfer-Encoding":"chunked"}, {"Content-Encoding":"gzip","Content-Length":"40"}]) {
      const reply = new Response('{"ok":true}', {headers: {"Cache-Control":"no-store","Content-Type":"application/json", ...extra}});
      assert.deepEqual(await readBoundedOwnerJSON(reply, 128, 256, undefined, representation), {ok:true});
    }
  }
});

test("DSH decoder rejects non-byte streams and retains established outcome if release fails", async () => {
  const headers = new Headers({"Content-Type":"application/json"});
  const malformed = new Response(new ReadableStream({start(c) { c.enqueue([123,125]); c.close(); }}), {headers});
  await assert.rejects(readBoundedOwnerJSON(malformed, 128, 256));
  assert.equal(malformed.body.locked, false);
  let reads = 0;
  let releases = 0;
  const body = {getReader() {return {
    async read() {return reads++ ? {done:true} : {done:false,value:Buffer.from('{"ok":true}')};},
    async cancel() {assert.fail("completed body must not be cancelled");},
    releaseLock() {releases++; throw new Error("adapter cleanup failure");},
  };}};
  assert.deepEqual(await readBoundedOwnerJSON({headers,body},128,256), {ok:true});
  assert.equal(releases,1);
});

test("DSH owner document admits only valid Unicode scalar strings and names", async () => {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  for (const representation of ["json", "private-json"]) {
    const read = raw => readBoundedOwnerJSON(new Response(raw, { headers }), 4096, 4096, undefined, representation);
    for (const raw of [
      '"\\ud800"', '{"\\udfff":true}', '{"name":"x\\udfff"}',
      '{"items":[{"name":"\\udc00\\ud800"}]}', '{"name":"\\ud800x"}',
      '["\\ud800"]', '{"\\ud800":{"nested":"valid"}}',
    ]) await assert.rejects(read(raw), undefined, raw);
    for (const raw of [
      '"\\ud83d\\ude00"', '{"\\ud83d\\ude00":"\\udbff\\udfff"}',
      '{"name":"\\u0635\\u0646\\u0639\\u0627\\u0621"}',
      '{"name":"\\\\ud800"}', '{"name":"\\ufffd","latitude":15.3694,"version":2}',
      '["", "\\u0000", "\\u007f", "a"]',
    ]) assert.deepEqual(await read(raw), JSON.parse(raw), raw);
  }
});

test("DSH actual HTTP wire rejects malformed Unicode without misclassifying a command", async t => {
  const { createServer } = await import("node:http");
  const { privateOwnerRequest } = await import("./private-owner-request.ts");
  let raw = '{"name":"\\ud800"}';
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(raw);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port;
  await assert.rejects(privateOwnerRequest(url, "/v1/stores/store-a/availability", bearer, "GET"), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  await assert.rejects(privateOwnerRequest(url, "/v1/stores/store-a/availability", bearer, "PATCH", {}), { status: 502, code: "OPERATION_RESULT_UNKNOWN" });
  raw = '{"name":"\\ud83d\\ude00"}';
  assert.deepEqual(await privateOwnerRequest(url, "/v1/stores/store-a/availability", bearer, "GET"), { name: "\u{1f600}" });
});

test("Captain standing admits only data snapshots without invoking accessors", () => {
  let calls = 0;
  const valid = { actorId: actor, status: "APPROVED", version: 1 };
  for (const value of [
    { ...valid, get status() { calls++; return "APPROVED"; } },
    Object.defineProperty({ ...valid }, "hidden", { value: true }),
    { ...valid, [Symbol("hidden")]: true },
    Object.assign(Object.create({ inherited: true }), valid),
  ]) assert.throws(() => captainStandingFrom(value, actor), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  assert.equal(calls, 0);
  assert.deepEqual(captainStandingFrom(valid, actor), valid);
});

test("Captain eligibility refuses revisions reserved for safety decisions", () => {
  const actorId = "captain-exact-revision";
  const max = Number.MAX_SAFE_INTEGER;
  const last = { actorId, status: "APPROVED", version: max - 2 };
  assert.deepEqual(captainStandingFrom(last, actorId), last);
  for (const version of [max - 1, max, max + 1]) {
    assert.throws(() => captainStandingFrom({ ...last, version }, actorId), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
});

test("DSH header receipt retires the native exchange on a backwards clock", async t => {
  let now = 100;
  let cancelled = 0;
  let ownerSignal;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    ownerSignal = init.signal;
    now = 90;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }));
  });
  const caller = new AbortController();
  await assert.rejects(fetchOwnerHeaders("http://127.0.0.1:3212", { signal: caller.signal }), /deadline/i);
  assert.equal(ownerSignal.aborted, true);
  assert.equal(caller.signal.aborted, false);
  assert.equal(cancelled, 1);
});

test("DSH header handoff rejects lifetime invalidation during cleanup", async t => {
  for (const invalidation of ["elapsed", "rollback", "nonfinite", "cancelled"]) {
    await t.test(invalidation, async t => {
      let now = 100;
      let cancelled = 0;
      let reads = 0;
      let transport;
      const caller = new AbortController();
      t.mock.method(performance, "now", () => now);
      const remove = caller.signal.removeEventListener.bind(caller.signal);
      t.mock.method(caller.signal, "removeEventListener", (...args) => {
        remove(...args);
        if (invalidation === "cancelled") caller.abort();
        else now = invalidation === "elapsed" ? 10_100 : invalidation === "rollback" ? 99 : NaN;
      });
      t.mock.method(globalThis, "fetch", async (_input, init) => {
        transport = init.signal;
        return new Response(new ReadableStream({
          pull(c) { reads++; c.enqueue(new TextEncoder().encode("{}")); c.close(); },
          cancel() { cancelled++; },
        }, { highWaterMark: 0 }));
      });
      await assert.rejects(fetchOwnerHeaders("http://127.0.0.1:3212", { signal: caller.signal }),
        invalidation === "cancelled" ? { code: "OWNER_RESPONSE_STALE" } : /deadline/i);
      assert.equal(transport.aborted, true);
      assert.equal(caller.signal.aborted, invalidation === "cancelled");
      assert.equal(reads, 0);
      assert.equal(cancelled, 1);
    });
  }
});

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { identityOperations, identityOperatorPermissions } from "@bthwani/identity";
import { resolveIsolatedOperatorConfig } from "./operator-passkey-config.ts";
import {
  boundedOperatorPermissionCommand, boundedRequestBody, boundedResponseJSON, isEmptyRequestBody, operatorIdentityRequest,
} from "./operator-passkey-transport.ts";

const goodEnv = {
  BTHWANI_ISOLATED_TEST_MODE: "true",
  OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true",
  OPERATOR_PASSKEY_BROWSER_ORIGIN: "http://localhost:13000",
  OPERATOR_PASSKEY_IDENTITY_ORIGIN: "http://127.0.0.1:18110",
};
const token = "A".repeat(43);

function ownerResponse(body, init = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(body, { ...init, headers });
}
function ownerJSON(value, init = {}) {
  return ownerResponse(JSON.stringify(value), init);
}

test("Operator browser and Identity must have distinct usable loopback endpoints", () => {
  assert.ok(resolveIsolatedOperatorConfig(goodEnv));
  for (const pair of [
    { OPERATOR_PASSKEY_IDENTITY_ORIGIN: "http://127.0.0.1:13000" },
    { OPERATOR_PASSKEY_IDENTITY_ORIGIN: "http://localhost:0" },
    { OPERATOR_PASSKEY_BROWSER_ORIGIN: "http://localhost:0" },
  ]) assert.equal(resolveIsolatedOperatorConfig({ ...goodEnv, ...pair }), null);
});

test("empty POST streams are valid logout requests, but bytes and transfer streams are rejected", async () => {
  const url = "http://localhost:13000/api/auth/session";
  const emptyStream = new Request(url, {
    method: "POST",
    body: new ReadableStream({ start(controller) { controller.close(); } }),
    duplex: "half",
  });
  assert.equal(await isEmptyRequestBody(emptyStream), true, "Next may expose zero-byte POST streams");
  assert.equal(await isEmptyRequestBody(new Request(url, { method: "POST" })), true);
  assert.equal(await isEmptyRequestBody(new Request(url, { method: "POST", body: "forged" })), false);
  const streamed = new Request(url, {
    method: "POST",
    body: new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(0));
      controller.enqueue(new TextEncoder().encode("unexpected"));
      controller.close();
    } }),
    duplex: "half",
  });
  assert.equal(await isEmptyRequestBody(streamed), false, "an empty first chunk is not an empty request");
  const declared = new Request(url, { method: "POST", headers: { "content-length": "3" } });
  assert.equal(await isEmptyRequestBody(declared), false);
});

test("stalled empty-body stream cannot hold the Operator logout endpoint indefinitely", { timeout: 3000 }, async () => {
  const stalled = new Request("http://localhost:13000/api/auth/session", {
    method: "POST",
    body: new ReadableStream({ start() { /* Deliberately never completes. */ } }),
    duplex: "half",
  });
  let deadline;
  try {
    const verdict = await Promise.race([
      isEmptyRequestBody(stalled),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Unbounded empty-body stream")), 1700);
      }),
    ]);
    assert.equal(verdict, false, "timeout must fail closed without contacting Identity");
  } finally {
    clearTimeout(deadline);
  }
});

test("stalled JSON assertion streams are rejected within a bounded deadline", { timeout: 4000 }, async () => {
  const request = new Request("http://localhost:13000/api/auth/passkey/authentication", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ceremonyId":'));
        // A malicious stream can stop transmitting without closing.
      },
    }),
    duplex: "half",
  });
  let deadline;
  try {
    const response = await Promise.race([
      boundedRequestBody(request),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Unbounded JSON assertion stream")), 2900);
      }),
    ]);
    assert.equal(response, null, "incomplete assertion must never be sent to Identity");
  } finally {
    clearTimeout(deadline);
  }
  const valid = '{"ceremonyId":"test"}';
  assert.equal(await boundedRequestBody(new Request("http://localhost:13000/api/auth/passkey/authentication", {
    method: "POST", body: valid, headers: { "content-type": "application/json" },
  })), valid);
});

test("stalled Identity response fails closed and cancels its stream before returning", { timeout: 7500 }, async () => {
  let cancelled = false;
  let controller;
  const response = ownerResponse(new ReadableStream({
    start(value) { controller = value; value.enqueue(new TextEncoder().encode('{"actorId":')); },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  let timer;
  try {
    const result = await Promise.race([
      boundedResponseJSON(response).then(() => "accepted", error => error.message),
      new Promise(resolve => { timer = setTimeout(() => resolve("unbounded"), 5800); }),
    ]);
    assert.equal(result, "Body read deadline exceeded");
    assert.equal(cancelled, true);
    assert.equal(response.body.locked, false);
  } finally {
    clearTimeout(timer);
    if (!cancelled) controller.close();
  }
});

test("oversized owner response cancels the remaining stream and releases its reader", async () => {
  let cancelled = false;
  const response = ownerResponse(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65537)); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(() => boundedResponseJSON(response));
  assert.equal(cancelled, true);
  assert.equal(response.body.locked, false);
});

test("body admission rejects invalid length, empty data, malformed UTF-8 and broken streams", async () => {
  const url = "http://localhost:13000/api/auth/passkey/authentication";
  const request = (body, headers = {}) => new Request(url, { method: "POST", body, headers: { "content-type": "application/json", ...headers }, duplex: "half" });
  for (const length of ["bogus", "65537"]) {
    assert.equal(await boundedRequestBody(request("{}", { "content-length": length })), null);
    await assert.rejects(() => boundedResponseJSON(ownerResponse("{}", { headers: { "content-length": length } })));
  }
  assert.equal(await boundedRequestBody(request(null)), null);
  assert.equal(await boundedRequestBody(request("")), null);
  assert.equal(await boundedRequestBody(request("12345"), 4), null);
  assert.equal(await boundedRequestBody(request(new Uint8Array([0xff]))), null);
  assert.equal(await isEmptyRequestBody(request(null, { "transfer-encoding": "chunked" })), false);
  assert.equal(await isEmptyRequestBody(request(null, { "content-length": "0" })), true);
  await assert.rejects(() => boundedResponseJSON(ownerResponse(null)));
  await assert.rejects(() => boundedResponseJSON(ownerResponse("not JSON")));
  await assert.rejects(() => boundedResponseJSON(ownerResponse(new Uint8Array([0xff]))));
  const locked = request("{}");
  const reader = locked.body.getReader();
  try { assert.equal(await boundedRequestBody(locked), null); }
  finally { reader.releaseLock(); }
  const broken = ownerResponse(new ReadableStream({ start(controller) { controller.error(new Error("source failed")); } }));
  await assert.rejects(() => boundedResponseJSON(broken));
  assert.equal(broken.body.locked, false);
  const valid = ownerResponse(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('{"value":'));
    controller.enqueue(new TextEncoder().encode('42}'));
    controller.close();
  }}), { headers: { "content-length": "12" } });
  assert.deepEqual(await boundedResponseJSON(valid), { value: 42 });
});

test("Identity transport permits only owner operations and preserves the finite request policy", async t => {
  const config = resolveIsolatedOperatorConfig(goodEnv);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return ownerJSON({});
  });
  await assert.rejects(() => operatorIdentityRequest(config, { method: "GET", path: "/v1/unowned" }, {}));
  assert.equal(calls.length, 0);
  await operatorIdentityRequest(config, identityOperations.beginOperatorPasskeyAuthentication, {
    cache: "force-cache", redirect: "follow", headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${config.identityOrigin}/v1/operators/passkey/authentication/options`);
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.redirect, "error");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("a rejected body does not wait for a source whose cancellation rejects", async () => {
  const response = ownerResponse(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65537)); },
    cancel() { return Promise.reject(new Error("uncooperative source")); },
  }));
  await assert.rejects(() => boundedResponseJSON(response));
  assert.equal(response.body.locked, false);
});

test("all rejected body declarations cancel the source without consuming or retaining it", async () => {
  const url = "http://localhost:13000/api/auth/passkey/authentication";
  const cases = [
    { headers: { "content-length": "65537" }, call: body => boundedResponseJSON(ownerResponse(body, { headers: { "content-length": "65537" } })).then(() => "accepted", () => "rejected"), expected: "rejected" },
    { headers: { "content-length": "broken" }, call: body => boundedRequestBody(new Request(url, { method: "POST", body, duplex: "half", headers: { "content-type": "application/json", "content-length": "broken" } })), expected: null },
    { headers: {}, call: body => boundedRequestBody(new Request(url, { method: "POST", body, duplex: "half", headers: { "content-type": "application/json" } }), 65537), expected: null },
    { headers: { "content-length": "1" }, call: body => isEmptyRequestBody(new Request(url, { method: "POST", body, duplex: "half", headers: { "content-length": "1" } })), expected: false },
    { headers: { "transfer-encoding": "chunked" }, call: body => isEmptyRequestBody(new Request(url, { method: "POST", body, duplex: "half", headers: { "transfer-encoding": "chunked" } })), expected: false },
  ];
  for (const { call, expected, headers } of cases) {
    let cancels = 0;
    const body = new ReadableStream({
      cancel() { cancels++; return Promise.reject(new Error("source cancel rejected")); },
    });
    assert.equal(await call(body), expected, JSON.stringify(headers));
    assert.equal(cancels, 1, JSON.stringify(headers));
    assert.equal(body.locked, false);
  }
});

test("Operator owner transport releases all non-admitted response streams without changing their status", async t => {
  const config = resolveIsolatedOperatorConfig(goodEnv);
  const operations = [
    [identityOperations.beginOperatorPasskeyAuthentication, 200],
    [identityOperations.finishOperatorPasskeyAuthentication, 200],
    [identityOperations.beginInitialOperatorPasskeyRegistration, 200],
    [identityOperations.finishInitialOperatorPasskeyRegistration, 201],
    [identityOperations.beginExistingOperatorPasskeyRecovery, 200],
    [identityOperations.finishExistingOperatorPasskeyRecovery, 200],
    [identityOperations.revokeCurrentIdentitySession, 204],
  ];
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [operation, accepted] of operations) {
    for (const status of [401, 403, 503, accepted === 201 ? 200 : 201]) {
      let cancelled = 0;
      const body = new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}); } });
      response = ownerResponse(body, { status });
      const reply = await operatorIdentityRequest(config, operation, {});
      assert.equal(reply.status, status);
      assert.equal(cancelled, 1, `${operation.path} ${status}`);
      assert.equal(body.locked, false);
    }
    if (accepted === 204) {
      response = ownerResponse(null, { status: accepted });
      assert.equal((await operatorIdentityRequest(config, operation, {})).status, 204);
    } else {
      response = ownerJSON({ admitted: true }, { status: accepted });
      const reply = await operatorIdentityRequest(config, operation, {});
      assert.deepEqual(await boundedResponseJSON(reply), { admitted: true });
    }
  }
});

test("Operator owner rejection closes a real HTTP stream and permits subsequent recovery", { timeout: 6000 }, async () => {
  let requests = 0;
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const server = createServer((_request, response) => {
    if (++requests === 1) {
      response.on("close", closed);
      response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
      response.write('{"code":"UNAUTHORIZED"');
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end('{"recovered":true}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let timer;
  try {
    const config = { ...resolveIsolatedOperatorConfig(goodEnv), identityOrigin: `http://127.0.0.1:${server.address().port}` };
    const operation = identityOperations.beginOperatorPasskeyAuthentication;
    assert.equal((await operatorIdentityRequest(config, operation, {})).status, 401);
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(false), 1500); });
    assert.notEqual(await Promise.race([disconnected, deadline]), false, "rejected socket remained open");
    const recovered = await operatorIdentityRequest(config, operation, {});
    assert.equal(recovered.status, 200);
    assert.deepEqual(await boundedResponseJSON(recovered), { recovered: true });
    assert.equal(requests, 2);
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("Operator response cleanup errors preserve authoritative rejection", async t => {
  const config = resolveIsolatedOperatorConfig(goodEnv);
  const operation = identityOperations.beginOperatorPasskeyAuthentication;
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const body of [
    null,
    { locked: true, cancel() { assert.fail("locked body is not owned"); } },
    { locked: false, cancel() { throw new Error("native cancellation failed"); } },
    { locked: false, cancel() { return Promise.reject(new Error("cancellation rejected")); } },
  ]) {
    response = { status: 401, body };
    assert.equal((await operatorIdentityRequest(config, operation, {})).status, 401);
  }
  response = { status: 503, get body() { throw new Error("native getter failed"); } };
  assert.equal((await operatorIdentityRequest(config, operation, {})).status, 503);
});

test("Operator empty owner receipt requires private metadata and no body", async t => {
  const config = resolveIsolatedOperatorConfig(goodEnv);
  const operation = { method: "DELETE", path: "/v1/sessions/current" };
  let reply;
  t.mock.method(globalThis, "fetch", async () => reply);
  for (const headers of [
    {},
    { "cache-control": "public" },
    { "cache-control": "no-store", "content-length": "1" },
    { "cache-control": "no-store", "transfer-encoding": "chunked" },
  ]) {
    reply = new Response(null, { status: 204, headers });
    await assert.rejects(() => operatorIdentityRequest(config, operation, {}), /Unexpected Identity empty receipt/);
  }
  let cancelled = 0;
  reply = { status: 204, headers: new Headers({ "cache-control": "no-store" }),
    body: new ReadableStream({ cancel() { cancelled++; } }) };
  await assert.rejects(() => operatorIdentityRequest(config, operation, {}), /Unexpected Identity empty receipt/);
  assert.equal(cancelled, 1);
  reply = new Response(null, { status: 204, headers: { "cache-control": "private, NO-STORE", "content-length": "0" } });
  assert.equal((await operatorIdentityRequest(config, operation, {})).status, 204);
});

test("Operator rejects inadmissible owner metadata without reading the stream", async () => {
  for (const headers of [
    { "content-type": "application/json" },
    { "content-type": "application/json", "cache-control": "no-store=false" },
    { "content-type": "text/plain", "cache-control": "no-store" },
    { "cache-control": "no-store" },
  ]) {
    let cancelled = 0;
    let pulled = 0;
    const stream = new ReadableStream({
      pull() { pulled++; },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    await assert.rejects(() => boundedResponseJSON(new Response(stream, { headers })));
    assert.equal(pulled, 0);
    assert.equal(cancelled, 1);
    assert.equal(stream.locked, false);
  }
  assert.deepEqual(await boundedResponseJSON(new Response('{"ok":true}', {
    headers: { "content-type": "Application/JSON; charset=utf-8", "cache-control": "private, NO-STORE" },
  })), { ok: true });
});

test("exact byte limits admit the boundary and reject the next byte", async () => {
  const value = "x".repeat(65534);
  assert.equal(await boundedResponseJSON(ownerJSON(value)), value);
  await assert.rejects(boundedResponseJSON(ownerJSON(`${value}x`)));
  const url = "http://localhost:13000/api/auth/session";
  const request = body => new Request(url, { method: "POST", body, headers: { "content-type": "application/json" } });
  assert.equal(await boundedRequestBody(request("abcd"), 4), "abcd");
  assert.equal(await boundedRequestBody(request("abcde"), 4), null);
  const arabic = String.fromCodePoint(0x0639);
  assert.equal(await boundedRequestBody(request(arabic), 2), arabic);
  assert.equal(await boundedRequestBody(request(arabic), 1), null);
  for (const cap of [-1, 1.5, 65537, Number.NaN]) {
    assert.equal(await boundedRequestBody(request("a"), cap), null);
  }
});

test("bounded Operator frames reject declaration mismatch and ambiguous encodings", async () => {
  const url = "http://localhost:13000/api/auth/passkey/authentication";
  const cases = [
    { body: "abcd", headers: { "content-length": "2" } },
    { body: "ab", headers: { "content-length": "4" } },
    { body: "{}", headers: { "content-length": "2", "transfer-encoding": "chunked" } },
    { body: "{}", headers: { "transfer-encoding": "gzip" } },
    { body: "{}", headers: { "content-encoding": "gzip" } },
    { body: new Uint8Array([239, 187, 191, 123, 125]), headers: {} },
  ];
  for (const { body, headers } of cases) {
    const request = new Request(url, { method: "POST", body, headers: { "content-type": "application/json", ...headers } });
    assert.equal(await boundedRequestBody(request), null, JSON.stringify(headers));
    await assert.rejects(() => boundedResponseJSON(ownerResponse(body, { headers })), JSON.stringify(headers));
  }
  for (const headers of [
    { "content-length": "2" },
    { "transfer-encoding": "chunked" },
    { "content-encoding": "identity" },
    {},
  ]) {
    assert.equal(await boundedRequestBody(new Request(url, { method: "POST", body: "{}", headers: { "content-type": "application/json", ...headers } })), "{}");
    assert.deepEqual(await boundedResponseJSON(ownerResponse("{}", { headers })), {});
  }
});

test("operator permission forms preserve exact audit text and reject ambiguous input", async () => {
  const request = (body) => new Request("http://localhost:13000/api/access/operators/synthetic/permissions/operations", {
    method: "PATCH", body, headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const valid = {
    state: "ACTIVE", expectedVersion: 0, operationId: "permission-fixture",
    reason: "synthetic audit + & = العربية \uFFFD",
  };
  const form = new URLSearchParams({ ...valid, expectedVersion: "0" }).toString();
  assert.deepEqual(await boundedOperatorPermissionCommand(request(form)), valid);
  assert.deepEqual(await boundedOperatorPermissionCommand(request(form.split("&").reverse().join("&"))), valid);
  assert.deepEqual(await boundedOperatorPermissionCommand(request(form.replace("expectedVersion=0", "expectedVersion=9007199254740990"))), {
    ...valid, expectedVersion: 9007199254740990,
  });
  const prefix = "state=ACTIVE&expectedVersion=0&operationId=permission-fixture&reason=";
  for (const body of [
    null, "", "?" + form, "&" + form, form + "&", form.replaceAll("&", "&&"),
    form + "&reason=duplicate", form.replace("operationId=", "other="),
    form.replace("operationId=", "%72eason="), form.replace("operationId=", "operationId"),
    form.replace("state=ACTIVE", "state=INVALID"),
    ...["00", "-1", "1e0", "9007199254740991", "9007199254740992"].map(
      (version) => form.replace("expectedVersion=0", "expectedVersion=" + version)),
    ...["%", "%GG", "%FF", "%ED%A0%80", "%C0%AF", "%F0%9F"].map((value) => prefix + value),
    prefix + "a".repeat(8192),
  ]) {
    assert.equal(await boundedOperatorPermissionCommand(request(body)), null, String(body).slice(0, 120));
  }
});

test("bounded Operator byte lifetime preserves completed outcomes and rejects non-byte chunks", async () => {
  const headers = new Headers({"content-type":"application/json", "cache-control":"no-store"});
  function faultyAdapter(body) {
    const reader = body.getReader();
    let cancels = 0, releases = 0;
    return {
      message: {headers, body:{getReader:()=>({
        read:()=>reader.read(),
        cancel(){cancels++; return reader.cancel();},
        releaseLock(){releases++; reader.releaseLock(); throw new Error("adapter release failure");},
      })}},
      verify(expectedCancels) {
        assert.equal(cancels, expectedCancels);
        assert.equal(releases, 1);
        assert.equal(body.locked, false);
      },
    };
  }
  const stream = (...chunks) => new ReadableStream({
    start(controller){for(const chunk of chunks) controller.enqueue(chunk); controller.close();},
  });
  const bytes = new TextEncoder();
  const cases = [
    {read:boundedResponseJSON, body:stream(bytes.encode("{}")), expected:{}, cancels:0},
    {read:boundedRequestBody, body:stream(bytes.encode("abc")), expected:"abc", cancels:0},
    {read:isEmptyRequestBody, body:stream(), expected:true, cancels:0},
    {read:boundedRequestBody, body:stream({0:97, length:1, byteLength:1}), expected:null, cancels:1},
    {read:boundedRequestBody, body:stream(bytes.encode("abc")), limit:2, expected:null, cancels:1},
  ];
  for(const item of cases) {
    const adapter = faultyAdapter(item.body);
    assert.deepEqual(await item.read(adapter.message,item.limit),item.expected);
    adapter.verify(item.cancels);
  }
  const malformed = faultyAdapter(stream(bytes.encode("{bad")));
  await assert.rejects(()=>boundedResponseJSON(malformed.message),SyntaxError);
  malformed.verify(0);
  const wrong = stream({0:97,length:1,byteLength:1});
  assert.equal(await boundedRequestBody({headers,body:wrong}),null);
  assert.equal(wrong.locked,false);
});

test("Operator access distinguishes owner refusals from malformed or incomplete evidence", async t => {
  const { readOperatorAccessState, readOriginalOperatorPermissionState } = await import("./operator-passkey-access.ts");
  const { readEffectiveOperatorPermission } = await import("@bthwani/identity");
  let scenario = "valid";
  let principalReads = 0;
  const calls = [];
  const expiry = new Date(Date.now() + 600000).toISOString();
  const server = createServer((req,res) => {
    calls.push(req.url);
    const principal = req.url === "/v1/sessions/current";
    if (principal) principalReads++;
    const permission = req.url.split("/").at(-1);
    let status = 200;
    let data = principal ? {actorId:"synthetic-operator",role:"operator",sessionExpiresAt:expiry}
      : {actorId:"synthetic-operator",permission};
    if (principal && principalReads === 2) {
      if (scenario === "late-denial") {status=401;data={error:"UNAUTHORIZED"};}
      if (scenario === "late-outage") {status=503;data={error:"OWNER_UNAVAILABLE"};}
      if (scenario === "late-actor") data.actorId = "other-synthetic";
      if (scenario === "late-role") data.role = "customer";
      if (scenario === "late-expiry") data.sessionExpiresAt = new Date(Date.now() - 1000).toISOString();
      if (scenario === "shorter-expiry") data.sessionExpiresAt = new Date(Date.parse(expiry) - 60000).toISOString();
      if (scenario === "longer-expiry") data.sessionExpiresAt = new Date(Date.parse(expiry) + 60000).toISOString();
    }
    if (principal && scenario === "other-role") data.role = "customer";
    if (principal && scenario === "invalid-other-role") data = {role:"customer"};
    if (principal && ["principal-denial","malformed-principal-denial"].includes(scenario)) {
      status = 401; data = scenario === "principal-denial" ? {error:"UNAUTHORIZED"} : {unexpected:true};
    }
    if (!principal && permission === "hr") {
      if (["grant-denial","malformed-grant-denial"].includes(scenario)) {
        status = 403; data = scenario === "grant-denial" ? {error:"FORBIDDEN"} : {unexpected:true};
      }
      if (scenario === "null-grant") data = null;
      if (scenario === "array-grant") data = [];
      if (scenario === "extra-grant") data.extra = true;
      if (scenario === "actor-mismatch") data.actorId = "other-synthetic";
      if (scenario === "permission-mismatch") data.permission = "finance";
      if (scenario === "unavailable") {status=503;data={error:"OWNER_UNAVAILABLE"};}
    }
    if (!principal && scenario === "revoked-and-unavailable") {
      if (permission === "hr") {status=401;data={error:"UNAUTHORIZED"};}
      if (permission === "finance") {status=503;data={error:"OWNER_UNAVAILABLE"};}
    }
    if (req.url === "/v1/operators/synthetic-operator/permissions") {
      data = {targetActorId:"synthetic-operator",permissions:[{permission:"hr",state:"ACTIVE",version:1}]};
      if (scenario === "original-denial") {status=403;data={error:"FORBIDDEN"};}
      if (scenario === "original-revoked") {status=401;data={error:"UNAUTHORIZED"};}
      if (scenario === "original-outage") {status=503;data={error:"OWNER_UNAVAILABLE"};}
      if (scenario === "original-mismatch") data.targetActorId = "other-synthetic";
    }
    let raw = JSON.stringify(data);
    if (principal && scenario === "duplicate-principal") raw = raw.replace('"role":"operator"','"role":"customer","role":"operator"');
    if (!principal && permission === "hr" && scenario === "duplicate-grant") raw = raw.replace('"permission":"hr"','"permission":"finance","permission":"hr"');
    res.writeHead(status, {"content-type":"application/json","cache-control":scenario==="bad-cache"?"public":"no-store",
      ...(status===401?{"www-authenticate":'Bearer realm="identity"'}:{})});
    res.end(raw);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const config = {...resolveIsolatedOperatorConfig(goodEnv),identityOrigin: new URL("http://127.0.0.1:" + server.address().port).origin};
  for (const [name,expected] of [
    ["valid","verified"],["grant-denial","verified"],["other-role","signed-out"],["invalid-other-role","unavailable"],
    ["principal-denial","signed-out"],["malformed-principal-denial","unavailable"],["malformed-grant-denial","unavailable"],
    ["duplicate-principal","unavailable"],["duplicate-grant","unavailable"],["actor-mismatch","unavailable"],
    ["permission-mismatch","unavailable"],["null-grant","unavailable"],["array-grant","unavailable"],["extra-grant","unavailable"],["unavailable","unavailable"],["bad-cache","unavailable"],
    ["revoked-and-unavailable","signed-out"],
    ["late-denial","signed-out"],["late-outage","unavailable"],["late-actor","unavailable"],
    ["late-role","unavailable"],["late-expiry","unavailable"],["shorter-expiry","verified"],["longer-expiry","verified"],
  ]) {
    await t.test(name, async () => {
      scenario=name;
      principalReads=0;
      const result=await readOperatorAccessState(config,token);
      assert.equal(result.status,expected,name);
      if(result.status==="verified") assert.deepEqual(result.access.grants,
        identityOperatorPermissions.filter(permission=>name!=="grant-denial"||permission!=="hr"));
      if (result.status === "verified") {
        assert.equal(principalReads, 2, name);
        assert.equal(result.access.sessionExpiresAt, name === "shorter-expiry" ? new Date(Date.parse(expiry)-60000).toISOString() : expiry, name);
      }
    });
  }
  for (const [name,expected] of [
    ["original-valid",{status:"verified",actorId:"synthetic-operator",permissions:[{permission:"hr",state:"ACTIVE",version:1}]}],
    ["original-denial",{status:"denied"}],["original-revoked",{status:"signed-out"}],
    ["original-outage",{status:"unavailable"}],["original-mismatch",{status:"unavailable"}],
  ]) {
    await t.test(name, async () => {
      scenario=name;
      assert.deepEqual(await readOriginalOperatorPermissionState(config,token,"synthetic-operator"),expected);
    });
  }
  const count=calls.length;
  for (const [actor,permission] of [["","hr"],["synthetic-operator","unknown"]]) {
    await assert.rejects(()=>readEffectiveOperatorPermission(config.identityOrigin,token,actor,permission), {code:"INVALID_REQUEST"});
  }
  assert.deepEqual(await readOperatorAccessState(config,token.slice(0,-1).concat("B")),{status:"signed-out"});
  assert.equal(calls.length,count);
  for (const operation of [identityOperations.getVerifiedIdentitySession, {method:"GET",path:"/v1/operators/me/permissions/hr"}]) {
    await assert.rejects(()=>operatorIdentityRequest(config,operation,{}), /Unexpected Identity owner operation/);
  }
  assert.equal(calls.length,count);
});

test("operator JSON replies reject ambiguous member names and rounded wire numbers", async () => {
  for (const raw of ['{"role":"customer","role":"operator"}', '{"role":"customer","\\u0072ole":"operator"}',
    '{"revision":1.00000000000000001}', '{"revision":1e-9999}', '{"actor":"\\ud800"}']) {
    await assert.rejects(() => boundedResponseJSON(ownerResponse(raw)), undefined, raw);
  }
  assert.deepEqual(await boundedResponseJSON(ownerResponse(' { "revision": 1, "name": "صنعاء" } ')), { revision: 1, name: "صنعاء" });
});

test("Operator JSON media admits one canonical UTF-8 representation in both directions", async t => {
  const url = "http://localhost:13000/api/auth/passkey/authentication";
  const body = '{"name":"صنعاء"}';
  for (const media of ["application/json", "Application/JSON; Charset=\"UTF-8\"", "application/json ; charset = utf-8"]) {
    await t.test("accept " + media, async () => {
      assert.equal(await boundedRequestBody(new Request(url, {method:"POST", body, headers:{"content-type":media}})), body);
      assert.deepEqual(await boundedResponseJSON(ownerResponse(body, {headers:{"content-type":media}})), {name:"صنعاء"});
    });
  }
  for (const media of ["application/json; charset=latin1", "application/json; charset=utf-8; charset=utf-8",
    "application/json; charset*=utf-8''utf-8", "application/json; other=x", "application/json; ",
    "application/json, application/json", "text/plain", "application/x-www-form-urlencoded"]) {
    await t.test("reject " + media, async () => {
      const request = new Request(url, {method:"POST", body, headers:{"content-type":media}});
      assert.equal(await boundedRequestBody(request), null, "request must reject the representation");
      assert.equal(request.body.locked, false);
      await assert.rejects(() => boundedResponseJSON(ownerResponse(body, {headers:{"content-type":media}})));
    });
  }
});
test("Operator owner JSON rejects ambiguous media before reading and releases the stream", async t => {
  for (const media of ["application/json; charset=latin1", "application/json; charset=utf-8; charset=utf-8",
    "application/json; other=x", "application/json; charset*=utf-8''utf-8"]) {
    await t.test(media, async () => {
      let pulled=0, cancelled=0;
      const stream=new ReadableStream({pull(c){pulled++;c.enqueue(new TextEncoder().encode("{}"));c.close();},
        cancel(){cancelled++;}}, {highWaterMark:0});
      await assert.rejects(() => boundedResponseJSON(ownerResponse(stream, {headers:{"content-type":media}})));
      assert.equal(pulled,0);
      assert.equal(cancelled,1);
      assert.equal(stream.locked,false);
    });
  }
});
test("Operator permission commands require their one UTF-8 form media profile", async t => {
  const url = "http://localhost:13000/api/access/operators/synthetic/permissions/operations";
  const body = "state=ACTIVE&expectedVersion=0&operationId=permission-fixture&reason=synthetic";
  for (const media of ["application/x-www-form-urlencoded", "Application/X-WWW-Form-Urlencoded; charset=\"UTF-8\""]) {
    await t.test("accept " + media, async () => {
      assert.deepEqual(await boundedOperatorPermissionCommand(new Request(url,{method:"PATCH",body,headers:{"content-type":media}})),
        {state:"ACTIVE",expectedVersion:0,operationId:"permission-fixture",reason:"synthetic"});
    });
  }
  for (const media of ["application/json", "text/plain", "application/x-www-form-urlencoded; charset=latin1",
    "application/x-www-form-urlencoded; charset=utf-8; charset=utf-8", "application/x-www-form-urlencoded; extra=x"]) {
    await t.test("reject " + media, async () => {
      const request = new Request(url,{method:"PATCH",body,headers:{"content-type":media}});
      assert.equal(await boundedOperatorPermissionCommand(request),null);
      assert.equal(request.body.locked,false);
    });
  }
});

test("Operator body budget includes metadata before acquiring a reader", async t => {
  let elapsed = 0, cancelled = 0, acquired = 0;
  t.mock.method(performance, "now", () => elapsed);
  const response = {
    get headers() {
      elapsed = 5000;
      return new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
    },
    body: {
      locked: false,
      async cancel() { cancelled++; },
      getReader() {
        acquired++;
        let reads = 0;
        return {
          async read() { return reads++ === 0 ? { done: false, value: new TextEncoder().encode("{}") } : { done: true }; },
          async cancel() { cancelled++; },
          releaseLock() {},
        };
      },
    },
  };
  await assert.rejects(boundedResponseJSON(response), /deadline/i);
  assert.equal(acquired, 0);
  assert.equal(cancelled, 1);
});

test("Operator projection never converts local elapsed time into owner denial", async t => {
  const { readOperatorAccessState } = await import("./operator-passkey-access.ts");
  const start = Date.now();
  let now = start;
  let scenario;
  let reads;
  const server = createServer((req, res) => {
    let status = 200;
    let value;
    if (req.url === "/v1/sessions/current") {
      reads++;
      const deadline = scenario === "subsecond-first" || (scenario === "subsecond-final" && reads === 2)
        ? start + 500 : scenario.startsWith("elapsed") ? start + 5000 : start + 600000;
      value = { actorId: "synthetic-operator", role: "operator", sessionExpiresAt: new Date(deadline).toISOString() };
    } else {
      const permission = req.url.split("/").at(-1);
      value = { actorId: "synthetic-operator", permission };
      if (permission === "hr" && scenario.startsWith("elapsed")) {
        now = start + 6000;
        if (scenario === "elapsed-denied") {
          status = 401;
          value = { error: "UNAUTHORIZED" };
        }
      }
    }
    res.writeHead(status, {
      "content-type": "application/json", "cache-control": "no-store",
      ...(status === 401 ? { "www-authenticate": 'Bearer realm="identity"' } : {}),
    });
    res.end(JSON.stringify(value));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const config = { ...resolveIsolatedOperatorConfig(goodEnv), identityOrigin: "http://127.0.0.1:" + server.address().port };
  for (const [name, expected] of [
    ["subsecond-first", "verified"], ["subsecond-final", "verified"],
    ["elapsed-grants", "unavailable"], ["elapsed-denied", "signed-out"],
  ]) {
    await t.test(name, async child => {
      scenario = name;
      reads = 0;
      now = start;
      child.mock.method(Date, "now", () => now);
      const result = await readOperatorAccessState(config, token);
      assert.equal(result.status, expected);
      if (result.status === "verified") {
        assert.equal(reads, 2);
        assert.equal(result.access.sessionExpiresAt, new Date(start + 500).toISOString());
        assert.deepEqual(result.access.grants, identityOperatorPermissions);
      } else {
        assert.equal(reads, 1);
      }
    });
  }
});

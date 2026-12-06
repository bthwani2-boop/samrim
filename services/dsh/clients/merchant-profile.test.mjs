import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  changeMerchantStoreProfile,
  confirmMerchantStoreProfileResult,
  getMerchantStoreProfile,
  parseMerchantStoreProfile,
  prepareMerchantStoreProfileChange,
  validMerchantStoreProfileChange,
} from "./merchant-profile.ts";

const command = Object.freeze({
  operationId: "profile-operation-001",
  expectedVersion: 1,
  name: "\u0645\u062a\u062c\u0631",
  description: "\u0648\u0635\u0641",
});
const storeId = "store-a";
const actorId = "merchant-a";
const bearer = Buffer.alloc(32, 7).toString("base64url");
const profile = Object.freeze({
  storeId, actorId, name: command.name, description: command.description, published: false, version: 2,
});

test("profile command is exact, bounded and independently immutable", () => {
  assert.equal(validMerchantStoreProfileChange(command), true);
  for (const valid of [
    { ...command, description: "" },
    { ...command, name: "\u{1f600}".repeat(120), description: "\u{1f600}".repeat(1000) },
    { ...command, expectedVersion: Number.MAX_SAFE_INTEGER - 1 },
    // Go's Unicode White_Space excludes BOM.
    { ...command, name: "\ufeffStore" },
  ]) assert.equal(validMerchantStoreProfileChange(valid), true);
  for (const invalid of [
    null, [], { ...command, name: " " }, { ...command, description: null }, { ...command, published: false },
    { ...command, operationId: "short" }, { ...command, expectedVersion: 0 },
    { ...command, expectedVersion: Number.MAX_SAFE_INTEGER }, { ...command, expectedVersion: 1.5 },
    { ...command, description: "\u0000" }, { ...command, name: "\ud800" },
    { ...command, description: "x".repeat(1001) }, { ...command, name: "x".repeat(121) },
    { ...command, name: "\u00a0Store" }, { ...command, description: "Text\u0085" },
    { ...command, name: "" }, { ...command, operationId: "profile-operation-001\n" },
    Object.create(command), Object.defineProperty({ ...command }, "hidden", { value: true }),
    { ...command, [Symbol("extra")]: true }, { ...command, toJSON() { return {}; } },
    new Proxy({ ...command }, { ownKeys() { throw new Error("invalid input"); } }),
  ]) {
    assert.equal(validMerchantStoreProfileChange(invalid), false);
    assert.throws(() => prepareMerchantStoreProfileChange(invalid), { code: "INVALID_STORE_PROFILE" });
  }

  let reads = 0;
  const accessor = { ...command, get name() { reads++; return "Store"; } };
  assert.equal(validMerchantStoreProfileChange(accessor), false);
  assert.throws(() => prepareMerchantStoreProfileChange(accessor), { code: "INVALID_STORE_PROFILE" });
  assert.equal(reads, 0);
  const input = { ...command };
  const snapshot = prepareMerchantStoreProfileChange(input);
  input.name = "Other";
  assert.deepEqual(snapshot, command);
  assert.ok(Object.isFrozen(snapshot));
  assert.notEqual(snapshot, input);
  const inheritedSerializer = Object.assign(Object.create({ toJSON() { reads++; return { wrong: true }; } }), command);
  assert.throws(() => prepareMerchantStoreProfileChange(inheritedSerializer), { code: "INVALID_STORE_PROFILE" });
  assert.equal(reads, 0);
  assert.deepEqual(prepareMerchantStoreProfileChange(Object.assign(Object.create(null), command)), command);
});

test("profile scope, response structure and exact immutable receipt", () => {
  assert.deepEqual(parseMerchantStoreProfile(profile, storeId, actorId), profile);
  assert.deepEqual(parseMerchantStoreProfile({ ...profile, published: true }, storeId, actorId), { ...profile, published: true });
  assert.equal(parseMerchantStoreProfile({ ...profile, version: Number.MAX_SAFE_INTEGER }, storeId, actorId).version, Number.MAX_SAFE_INTEGER);
  for (const value of [
    null, { ...profile, actorId: "merchant-b" }, { ...profile, storeId: "store-b" },
    { ...profile, version: 0 }, { ...profile, version: Number.MAX_SAFE_INTEGER + 1 },
    { ...profile, unknown: 1 }, { ...profile, name: " " }, { ...profile, description: "\ud800" },
    { ...profile, published: 1 }, { ...profile, [Symbol("extra")]: 1 },
  ]) assert.throws(() => parseMerchantStoreProfile(value, storeId, actorId), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => parseMerchantStoreProfile(profile, "../store-a", actorId), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => parseMerchantStoreProfile({ ...profile, actorId: "" }, storeId, ""), { code: "OWNER_RESPONSE_INVALID" });
  const snapshot = prepareMerchantStoreProfileChange(command);
  assert.deepEqual(confirmMerchantStoreProfileResult({ profile, replay: true }, storeId, actorId, snapshot), { profile, replay: true });
  for (const value of [
    null, { profile, replay: 1 }, { profile, replay: false, extra: true },
    ...[
      { ...profile, published: true }, { ...profile, name: "Different" },
      { ...profile, description: "" }, { ...profile, version: 3 }, { ...profile, actorId: "merchant-b" },
    ].map(p => ({ profile: p, replay: false })),
  ]) assert.throws(() => confirmMerchantStoreProfileResult(value, storeId, actorId, snapshot), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.throws(() => confirmMerchantStoreProfileResult({ profile, replay: true }, storeId, actorId,
    { ...command, expectedVersion: 0 }), { code: "OPERATION_RESULT_UNKNOWN" });
});

async function ownerFixture(t, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = { method: req.method, path: req.url, headers: req.headers, body };
    calls.push(call);
    const reply = respond(call);
    res.writeHead(reply.status ?? 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(reply.body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return { calls, origin: "http://127.0.0.1:" + server.address().port };
}

test("actual HTTP sends only the generated owner route and exact admitted data", async t => {
  const { calls, origin } = await ownerFixture(t, call => ({
    body: call.method === "GET" ? profile : { profile, replay: false },
  }));
  assert.deepEqual(await getMerchantStoreProfile(origin, storeId, actorId, bearer), profile);
  assert.deepEqual(await changeMerchantStoreProfile(origin, storeId, actorId, bearer, command), { profile, replay: false });
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ["GET", "/v1/stores/store-a/profile"], ["PATCH", "/v1/stores/store-a/profile"],
  ]);
  assert.equal(calls[0].body, "");
  assert.equal(calls[1].headers.authorization, "Bearer " + bearer);
  assert.equal(calls[1].headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[1].body), command);

  await assert.rejects(getMerchantStoreProfile(origin, "../other", actorId, bearer), { code: "STORE_ID_INVALID" });
  await assert.rejects(changeMerchantStoreProfile(origin, "../other", actorId, bearer, command), { code: "STORE_ID_INVALID" });
  await assert.rejects(changeMerchantStoreProfile(origin, storeId, actorId, bearer, { ...command, name: "" }), { code: "INVALID_STORE_PROFILE" });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(changeMerchantStoreProfile(origin, storeId, actorId, bearer, command, controller.signal),
    { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(calls.length, 2);
});

test("mutation during actual HTTP cannot substitute a receipt or reject the genuine receipt", async t => {
  const input = { ...command };
  let substitute = true;
  const { calls, origin } = await ownerFixture(t, () => {
    input.name = "Substituted";
    input.expectedVersion = 7;
    input.description = "Changed";
    return {
      body: substitute
        ? { profile: { ...profile, name: input.name, version: 8, description: input.description }, replay: false }
        : { profile, replay: true },
    };
  });
  await assert.rejects(changeMerchantStoreProfile(origin, storeId, actorId, bearer, input),
    { code: "OPERATION_RESULT_UNKNOWN" });
  assert.deepEqual(JSON.parse(calls[0].body), command);
  Object.assign(input, command);
  substitute = false;
  assert.deepEqual(await changeMerchantStoreProfile(origin, storeId, actorId, bearer, input), { profile, replay: true });
  assert.deepEqual(JSON.parse(calls[1].body), command);
  assert.equal(input.expectedVersion, 7);
  assert.equal(input.name, "Substituted");
});

test("known owner rejection and ambiguous HTTP failure preserve distinct outcomes", async t => {
  let status = 409;
  let code = "STORE_PROFILE_VERSION_CONFLICT";
  const { origin, calls } = await ownerFixture(t, () => ({
    status,
    body: { code },
  }));
  await assert.rejects(changeMerchantStoreProfile(origin, storeId, actorId, bearer, command),
    { status: 409, code: "STORE_PROFILE_VERSION_CONFLICT" });
  status = 403;
  code = "STORE_PROFILE_PUBLISHED";
  await assert.rejects(changeMerchantStoreProfile(origin, storeId, actorId, bearer, command),
    { status: 403, code: "STORE_PROFILE_PUBLISHED" });
  code = "STORE_OPERATION_FORBIDDEN";
  await assert.rejects(changeMerchantStoreProfile(origin, storeId, actorId, bearer, command),
    { status: 403, code: "STORE_OPERATION_FORBIDDEN" });
  status = 503;
  await assert.rejects(changeMerchantStoreProfile(origin, storeId, actorId, bearer, command),
    { status: 503, code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(calls.length, 4);
});


test("profile read and change admit only canonical actor context before HTTP", async t => {
  const invalidActors = [null,123,true,["merchant-a"],{},"","a "," a","a\u0000b","a\u0085b","\uD800","\u0639".repeat(65),"\u{1F600}".repeat(33),"a".repeat(129)];
  const validActors = ["merchant-a","\u0639".repeat(64),"\u{1F600}".repeat(32),"\uFEFFactor","a\uFFFDb","a b","a".repeat(128)];
  for (const id of validActors) {
    const value={...profile,actorId:id};
    assert.equal(parseMerchantStoreProfile(value,storeId,id).actorId,id);
    assert.equal(confirmMerchantStoreProfileResult({profile:value,replay:false},storeId,id,command).profile.actorId,id);
  }
  const {calls,origin}=await ownerFixture(t,call=>({body:call.method==="GET"?profile:{profile,replay:false}}));
  for (const id of invalidActors) {
    const value={...profile,actorId:id};
    assert.throws(()=>parseMerchantStoreProfile(value,storeId,id),{code:"OWNER_RESPONSE_INVALID"});
    assert.throws(()=>confirmMerchantStoreProfileResult({profile:value,replay:false},storeId,id,command),{code:"OPERATION_RESULT_UNKNOWN"});
    await assert.rejects(getMerchantStoreProfile(origin,storeId,id,bearer),{status:400,code:"INVALID_STORE_PROFILE"});
    await assert.rejects(changeMerchantStoreProfile(origin,storeId,id,bearer,command),{status:400,code:"INVALID_STORE_PROFILE"});
  }
  assert.equal(calls.length,0);
});

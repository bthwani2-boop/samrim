import assert from "node:assert/strict";
import { test } from "node:test";
import {
  listOperatorCaptainInterest,
  markOperatorCaptainInterestContacted,
  submitCaptainInterest,
  validCaptainInterest,
} from "./captain-interest.ts";

const origin = "http://127.0.0.1:33113";
const bearer = Buffer.alloc(32, 5).toString("base64url");
const candidate = {
  name: "Test Captain", phone: "771234567", city: "Sanaa", district: "Test District",
  vehicleType: "MOTORCYCLE", plateRegistered: true, phoneType: "SMART", experienced: false,
};
const record = { ...candidate, id: 13, contacted: false, createdAt: "2026-11-23T00:00:00Z" };
const reply = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

test("public intake sends only contact details without a session", async t => {
  const network = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), origin + "/v1/captain-interest");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(!Object.hasOwn(init.headers, "Authorization"));
    assert.deepEqual(JSON.parse(init.body), candidate);
    return reply({ received: true }, 202);
  });
  assert.equal(await submitCaptainInterest(origin, candidate), undefined);
  assert.equal(network.mock.callCount(), 1);
});

test("invalid public contact data never reaches the owner", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid data sent"));
  for (const invalid of [
    { ...candidate, phone: "123" },
    { ...candidate, status: "APPROVED" },
    { ...candidate, role: "captain" },
    { ...candidate, name: "x" },
    { ...candidate, name: "a".repeat(101) },
    { ...candidate, vehicleType: "BICYCLE", plateRegistered: true },
    { ...candidate, experienced: false, experienceDetails: "Not allowed" },
  ]) {
    assert.equal(validCaptainInterest(invalid), false);
    await assert.rejects(submitCaptainInterest(origin, invalid), { code: "INVALID_REQUEST" });
  }
  assert.equal(network.mock.callCount(), 0);
});

test("public receipt never admits an account or an ambiguous result", async t => {
  for (const [response, code] of [
    [reply({ received: true, actorId: "unexpected" }, 202), "OPERATION_RESULT_UNKNOWN"],
    [reply({ received: false }, 202), "OPERATION_RESULT_UNKNOWN"],
    [reply({ received: true }, 200), "OPERATION_RESULT_UNKNOWN"],
    [reply({}, 429), "RATE_LIMITED"],
    [reply({}, 400), "INVALID_REQUEST"],
  ]) {
    const network = t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(submitCaptainInterest(origin, candidate), { code });
    assert.equal(network.mock.callCount(), 1);
    network.mock.restore();
  }
});

test("private list and contact use exact owner paths and the supplied bearer", async t => {
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
    if (init.method === "GET") {
      const target = new URL(url);
      assert.equal(target.origin + target.pathname, origin + "/v1/operators/captain-interest");
      assert.deepEqual(Object.fromEntries(target.searchParams), { limit: "20", before: "14", city: "Sanaa", vehicle: "MOTORCYCLE", contacted: "false" });
      return reply({ items: [record] });
    }
    assert.equal(init.method, "PATCH");
    assert.equal(String(url), origin + "/v1/operators/captain-interest/13/contact");
    assert.deepEqual(JSON.parse(init.body), { contacted: true });
    return reply({ ...record, contacted: true });
  });
  assert.deepEqual(await listOperatorCaptainInterest(origin, bearer, { before: 14, city: "Sanaa", vehicle: "MOTORCYCLE", contacted: false }), { items: [record] });
  assert.deepEqual(await markOperatorCaptainInterestContacted(origin, bearer, 13), { ...record, contacted: true });
  assert.equal(calls.mock.callCount(), 2);
});

test("private request rejects malformed bounds and missing credentials without network", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid data sent"));
  for (const options of [{ limit: 0 }, { limit: 51 }, { before: 0 }, { city: "x" }, { vehicle: "OTHER" }]) {
    await assert.rejects(listOperatorCaptainInterest(origin, bearer, options), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(markOperatorCaptainInterestContacted(origin, bearer, 0), { code: "INVALID_REQUEST" });
  await assert.rejects(listOperatorCaptainInterest(origin, ""), { code: "UNAUTHENTICATED" });
  assert.equal(network.mock.callCount(), 0);
});

test("private read rejects unexpected fields, duplicate records and invalid cursor", async t => {
  for (const body of [
    { items: [{ ...record, role: "captain" }] },
    { items: [record, record] },
    { items: [record], nextCursor: "0" },
    { items: [{ ...record, id: -1 }] },
    { items: [{ ...record, contacted: "false" }] },
  ]) {
    const network = t.mock.method(globalThis, "fetch", async () => reply(body));
    await assert.rejects(listOperatorCaptainInterest(origin, bearer), { code: "OWNER_RESPONSE_INVALID" });
    network.mock.restore();
  }
});

test("contact acknowledgement must describe the requested candidate and completed contact", async t => {
  for (const body of [record, { ...record, id: 14, contacted: true }, { ...record, contacted: true, role: "captain" }]) {
    const network = t.mock.method(globalThis, "fetch", async () => reply(body));
    await assert.rejects(markOperatorCaptainInterestContacted(origin, bearer, 13), { code: "OPERATION_RESULT_UNKNOWN" });
    network.mock.restore();
  }
});

test("owner authorization failure stays a failure, not an empty list or contact success", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => reply({ error: "FORBIDDEN" }, 403));
  await assert.rejects(listOperatorCaptainInterest(origin, bearer), { status: 403, code: "FORBIDDEN" });
  await assert.rejects(markOperatorCaptainInterestContacted(origin, bearer, 13), { status: 403, code: "FORBIDDEN" });
  assert.equal(network.mock.callCount(), 2);
});

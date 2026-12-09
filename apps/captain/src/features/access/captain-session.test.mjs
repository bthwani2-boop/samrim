import assert from "node:assert/strict";
import { test } from "node:test";
import { captureCaptainSession, hasActiveCaptainSession } from "./captain-session.ts";

const now = Date.parse("2026-11-29T00:00:00Z");
const valid = Object.freeze({
  actorId: "captain-1", role: "captain", sessionExpiresAt: "2026-11-29T00:01:00Z",
});

test("presentation accepts a canonical current Captain view, not another role", t => {
  t.mock.method(Date, "now", () => now);
  assert.equal(hasActiveCaptainSession(valid), true);
  for (const role of ["customer", "merchant", "operator", "CAPTAIN", "", null, 1]) {
    assert.equal(hasActiveCaptainSession({ ...valid, role }), false);
  }
});

test("session expiry denies exactly at the boundary and cannot be extended by presentation", t => {
  const clock = t.mock.method(Date, "now", () => now + 59_999);
  t.mock.method(performance, "now", () => 100);
  const session = { ...valid };
  assert.equal(hasActiveCaptainSession(session), true);
  clock.mock.mockImplementation(() => now + 60_000);
  assert.equal(hasActiveCaptainSession(session), false);
  clock.mock.mockImplementation(() => now + 60_001);
  assert.equal(hasActiveCaptainSession(session), false);
});

test("malformed, noncanonical and incomplete owner representations fail closed", t => {
  t.mock.method(Date, "now", () => now);
  const malformed = [
    null, undefined, 1, "captain", [], {},
    { actorId: valid.actorId, role: valid.role },
    { ...valid, extra: true },
    Object.create(valid),
    { ...valid, sessionExpiresAt: "2026-11-29" },
    { ...valid, sessionExpiresAt: "invalid" },
    { ...valid, sessionExpiresAt: null },
    { ...valid, sessionExpiresAt: now + 60_000 },
    { ...valid, get role() { throw new Error("invalid response"); } },
  ];
  for (const value of malformed) {
    assert.equal(hasActiveCaptainSession(value), false);
  }
});

test("actor identity follows the original Identity owner UTF-8 contract", t => {
  t.mock.method(Date, "now", () => now);
  for (const actorId of ["x", "x".repeat(128), "ش".repeat(64)]) {
    assert.equal(hasActiveCaptainSession({ ...valid, actorId }), true);
  }
  for (const actorId of ["", " ", " captain", "captain ", "captain\u0000forged",
    "\ud800", "x".repeat(129), "ش".repeat(65), null, 1]) {
    assert.equal(hasActiveCaptainSession({ ...valid, actorId }), false);
  }
});

test("canonical detached receipt retains its original monotonic deadline across consumers", t => {
  let wall = now, mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const input = { ...valid, sessionExpiresAt: new Date(now + 500).toISOString() };
  const original = captureCaptainSession(input);
  assert.ok(original);
  assert.ok(Object.isFrozen(original.session));
  assert.notEqual(original.session, input);
  input.actorId = "different";
  input.sessionExpiresAt = new Date(now + 60000).toISOString();
  const copy = captureCaptainSession(original.session);
  assert.ok(copy);
  assert.equal(copy.session.actorId, valid.actorId);
  assert.equal(copy.now, original.now);
  assert.equal(copy.expiresAt, now + 500);
  mono += 1000;
  wall -= 10000;
  assert.equal(captureCaptainSession(original.session), null);
  assert.equal(captureCaptainSession(copy.session), null);
  assert.equal(hasActiveCaptainSession(original.session), false);
  let getterCalls = 0;
  assert.equal(captureCaptainSession({ ...valid, get actorId() { getterCalls++; return "forged"; } }), null);
  assert.equal(getterCalls, 0);
});

test("a captured source receipt never acquires a fresh clock after its original admission expires", t => {
  let wall = now, mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const input = { ...valid, sessionExpiresAt: new Date(now + 500).toISOString() };
  const start = mono;
  const admitted = () => now + mono - start;
  assert.ok(captureCaptainSession(input, admitted));
  const predicateInput = { ...input };
  assert.equal(hasActiveCaptainSession(predicateInput), true);
  mono += 1000;
  wall -= 10000;
  assert.equal(captureCaptainSession(input), null);
  assert.equal(hasActiveCaptainSession(predicateInput), false);
});

test("forward wall expiry observed by Captain admission cannot be undone by rollback", t => {
  let wall = now;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => 100);
  const source = { ...valid, sessionExpiresAt: new Date(now + 500).toISOString() };
  const receipt = captureCaptainSession(source);
  assert.ok(receipt);
  wall = now + 1000;
  assert.equal(captureCaptainSession(receipt.session), null);
  wall = now;
  assert.equal(captureCaptainSession(receipt.session), null);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { IdentityClientError } from "@bthwani/identity";
import { createDirectCustomerOwner, createNativeCustomerOwner } from "./customer-owner-session.ts";

const actorId = "fixture-customer";
const familyId = "12345678-1234-4234-8234-123456789abc";
const now = Date.parse("2026-12-03T00:00:00Z");
const expiresAt = now + 1000;
const proof = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(expiresAt).toISOString() });
const admission = async () => ({ enabled: true, session: proof() });
const signal = () => new AbortController().signal;
const config = () => ({ platform: "android", isDevice: false, development: true,
  identityOrigin: "http://10.0.2.2:18111", dshOrigin: "http://10.0.2.2:18112" });
function native(overrides = {}) {
  return createNativeCustomerOwner({
    configuration: config, readAdmission: admission,
    withRead: async (_signal, read) => ({ kind: "ready", value: await read("synthetic"), expiresAt }),
    ...overrides,
  });
}
function clock(t, expireAtCheck) {
  let wall = now, checks = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => {
    if (++checks === expireAtCheck) wall = expiresAt;
    return 0;
  });
  return () => { wall = expiresAt; };
}
function direct(read = async () => ({ enabled: true, renewalRequired: false, session: { ...proof(), familyId } })) {
  return createDirectCustomerOwner({ configured: () => true, observe: read, renew: read });
}

async function acquire(owner, lifetime, actor) {
  return (await owner.execute(lifetime, actor, false, async session => ({
    value: session, expiresAt: Date.parse(session.sessionExpiresAt),
  }))).value;
}

test("native Customer verification rejects expiry at the final delivery boundary", async t => {
  clock(t, 2);
  await assert.rejects(native().verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
});
test("direct Customer verification rejects expiry at final delivery after initial family admission", async t => {
  let wall = now, checks = 0;
  t.mock.method(Date, "now", () => wall);
  const owner = direct();
  await acquire(owner, signal());
  t.mock.method(performance, "now", () => { if (++checks === 2) wall = expiresAt; return 0; });
  await assert.rejects(owner.verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
});
test("native owner does not dispatch a read after the original Identity proof expires", async t => {
  const expire = clock(t);
  let dispatched = 0;
  const owner = native({
    async withRead(_signal, read) {
      expire();
      return { kind: "ready", value: await read("synthetic"), expiresAt: expiresAt + 10000 };
    },
  });
  await assert.rejects(owner.execute(signal(), actorId, false, async () => {
    dispatched++;
    return { actorId };
  }), { code: "UNAUTHORIZED" });
  assert.equal(dispatched, 0);
});
test("direct owner cannot dispatch an operation after its initial proof expires", async t => {
  const expire = clock(t);
  const owner = direct();
  await acquire(owner, signal());
  let sent = 0;
  await assert.rejects(owner.execute(signal(), actorId, true, async (_session, _signal, dispatch) => {
    expire();
    dispatch();
    sent++;
    return { value: { actorId }, expiresAt: expiresAt + 1000 };
  }), { code: "UNAUTHORIZED" });
  assert.equal(sent, 0);
});
test("native owner rejects expiry after the final asynchronous exchange", async t => {
  clock(t, 3);
  await assert.rejects(native().execute(signal(), actorId, false, async () => ({ actorId })), { code: "UNAUTHORIZED" });
});
test("direct owner rejects expired final reads and reports dispatched writes as unknown", async t => {
  for (const mutation of [false, true]) {
    await t.test(String(mutation), async sub => {
      const expire = clock(sub);
      const owner = direct();
      await acquire(owner, signal());
      let dispatched = 0;
      await assert.rejects(owner.execute(signal(), actorId, mutation, async (_session, _signal, dispatch) => {
        dispatch(); dispatched++;
        await Promise.resolve(); expire();
        return { value: { actorId }, expiresAt: expiresAt + 1000 };
      }), { code: mutation ? "OPERATION_RESULT_UNKNOWN" : "UNAUTHORIZED" });
      assert.equal(dispatched, 1);
    });
  }
});
test("late Identity denial is unavailable evidence even before the operation timer fires", async t => {
  for (const platform of ["native", "web"]) {
    await t.test(platform, async sub => {
      let elapsed = 0;
      sub.mock.method(Date, "now", () => now);
      sub.mock.method(performance, "now", () => elapsed);
      const read = async () => { elapsed = 15000; throw new IdentityClientError(401, "UNAUTHORIZED"); };
      const pending = platform === "native"
        ? native({ readAdmission: read }).verifySession(signal(), actorId)
        : acquire(direct(read), signal());
      await assert.rejects(pending, { code: "OWNER_UNAVAILABLE" });
    });
  }
});
test("Customer read admission refuses noncanonical or unbound proof without contacting the business owner", async t => {
  t.mock.method(Date, "now", () => now);
  let dispatched = 0;
  let current = proof();
  const owner = native({ readAdmission: async () => ({ enabled: true, session: current }),
    async withRead() { dispatched++; return { kind: "unavailable" }; } });
  for (const session of [
    { ...proof(), sessionExpiresAt: "2027-02-30T00:00:00Z" },
    { ...proof(), sessionExpiresAt: "2027-01-01" },
    { ...proof(), actorId: " customer" },
  ]) {
    current = session;
    await assert.rejects(owner.execute(signal(), undefined, false, async () => assert.fail("invalid Identity proof reached the owner")), { code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(dispatched, 0);
});
test("direct Customer visits share one family admission for initial reads, followups and writes", async () => {
  const first = familyId;
  const second = "12345678-1234-4234-8234-123456789abd";
  let family = first, enabled = true, observations = 0;
  const current = async (_signal, expected) => {
    observations++;
    if (!enabled) return { enabled: false, session: null, renewalRequired: false };
    if (expected && expected.familyId !== family) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    return { enabled: true, renewalRequired: false, session: {
      actorId, role: "customer", familyId: family, sessionExpiresAt: new Date(Date.now() + 60000).toISOString(),
    } };
  };
  const visit = direct(current);
  await assert.rejects(acquire(visit, signal(), actorId), { code: "UNAUTHORIZED" });
  assert.equal(observations, 0);
  assert.equal((await acquire(visit, signal())).familyId, first);
  assert.equal((await visit.verifySession(signal(), actorId)).familyId, first);
  assert.equal((await acquire(visit, signal(), actorId)).familyId, first);
  enabled = false;
  await assert.rejects(acquire(visit, signal(), actorId), { code: "OWNER_UNAVAILABLE" });
  enabled = true;
  family = second;
  await assert.rejects(acquire(visit, signal(), actorId), { code: "UNAUTHORIZED" });
  await assert.rejects(acquire(visit, signal()), { code: "UNAUTHORIZED" });
  await assert.rejects(visit.verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
  assert.equal((await acquire(direct(current), signal())).familyId, second);
});

test("only the exact Identity status and code can deny a Customer browser session context", async t => {
  clock(t);
  for (const [status, code, expected] of [
    [409, "SESSION_CONTEXT_CHANGED", "UNAUTHORIZED"],
    [401, "UNAUTHORIZED", "UNAUTHORIZED"],
    [503, "SESSION_CONTEXT_CHANGED", "OWNER_UNAVAILABLE"],
    [409, "UNAUTHORIZED", "OWNER_UNAVAILABLE"],
    [403, "SESSION_CONTEXT_CHANGED", "OWNER_UNAVAILABLE"],
  ]) {
    const owner = direct(async () => { throw new IdentityClientError(status, code); });
    await assert.rejects(owner.execute(signal(), undefined, false, async () => assert.fail("invalid session dispatched")), { code: expected });
  }
});

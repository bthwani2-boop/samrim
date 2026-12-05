import assert from "node:assert/strict";
import { test } from "node:test";
import { IdentityClientError } from "@bthwani/identity";
import { createDirectCustomerOwner, createNativeCustomerOwner, createWebCustomerOwner } from "./customer-owner-session.ts";

const actorId = "fixture-customer";
const now = Date.parse("2026-12-03T00:00:00Z");
const expiresAt = now + 1000;
const proof = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(expiresAt).toISOString() });
const admission = async () => ({ enabled: true, session: proof() });
const signal = () => new AbortController().signal;
const config = () => ({ platform: "android", isDevice: false, development: true,
  identityOrigin: "http://10.0.2.2:18111", dshOrigin: "http://10.0.2.2:18112" });
const path = "/api/customer-auth/favorite-stores";
const parse = (value, actor) => { assert.equal(value.actorId, actor); return value; };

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

test("both Customer verification surfaces reject expiry at the final delivery boundary", async t => {
  await t.test("native", async sub => {
    clock(sub, 2);
    await assert.rejects(native().verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
  });
  await t.test("web", async sub => {
    clock(sub, 2);
    await assert.rejects(createWebCustomerOwner(admission, path, 4096).verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
  });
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

test("web owner does not dispatch a read after the initial proof expires", async t => {
  clock(t, 2);
  let dispatched = 0;
  t.mock.method(globalThis, "fetch", async () => {
    dispatched++;
    return Response.json({ actorId }, { headers: { "Cache-Control": "no-store" } });
  });
  await assert.rejects(createWebCustomerOwner(admission, path, 4096).execute(
    signal(), actorId, new URLSearchParams(), "GET", parse), { code: "UNAUTHORIZED" });
  assert.equal(dispatched, 0);
});

test("both Customer owner read receipts reject expiry after the final asynchronous exchange", async t => {
  await t.test("native", async sub => {
    clock(sub, 3);
    await assert.rejects(native().execute(signal(), actorId, false, async () => ({ actorId })), { code: "UNAUTHORIZED" });
  });
  await t.test("web", async sub => {
    let wall = now, reads = 0;
    sub.mock.method(Date, "now", () => wall);
    sub.mock.method(performance, "now", () => {
      if (reads === 2) wall = expiresAt;
      return 0;
    });
    sub.mock.method(globalThis, "fetch", async () => Response.json({ actorId }, {
      headers: { "Cache-Control": "no-store" },
    }));
    const owner = createWebCustomerOwner(async () => { reads++; return admission(); }, path, 4096);
    await assert.rejects(owner.execute(signal(), actorId, new URLSearchParams(), "GET", parse), { code: "UNAUTHORIZED" });
    assert.equal(reads, 2);
  });
});


test("late Identity denial is unavailable evidence even before the operation timer fires", async t => {
  for (const platform of ["native", "web"]) {
    await t.test(platform, async sub => {
      let elapsed = 0;
      sub.mock.method(Date, "now", () => now);
      sub.mock.method(performance, "now", () => elapsed);
      const read = async () => {
        elapsed = 15000;
        throw new IdentityClientError(401, "UNAUTHORIZED");
      };
      const owner = platform === "native" ? native({ readAdmission: read }) : createWebCustomerOwner(read, path, 4096);
      await assert.rejects(owner.verifySession(signal(), actorId), { code: "OWNER_UNAVAILABLE" });
    });
  }
});

test("Customer read admission refuses noncanonical or unbound proof without contacting the business owner", async t => {
  t.mock.method(Date, "now", () => now);
  let dispatched = 0;
  let current = proof();
  const owner = native({
    readAdmission: async () => ({ enabled: true, session: current }),
    async withRead() { dispatched++; return { kind: "unavailable" }; },
  });
  for (const session of [
    { ...proof(), sessionExpiresAt: "2027-02-30T00:00:00Z" },
    { ...proof(), sessionExpiresAt: "2027-01-01" },
    { ...proof(), actorId: " customer" },
  ]) {
    current = session;
    await assert.rejects(owner.execute(signal(), undefined, false, async () => {
      assert.fail("invalid Identity proof reached the owner");
    }), { code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(dispatched, 0);
});
test("direct Customer visits share one family admission for initial reads, followups and writes", async () => {
  const first = "12345678-1234-4234-8234-123456789abc";
  const second = "12345678-1234-4234-8234-123456789abd";
  let familyId = first, enabled = true, observations = 0;
  const current = async (_signal, expected) => {
    observations++;
    if (!enabled) return { enabled: false, session: null, renewalRequired: false };
    if (expected && expected.familyId !== familyId) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    return { enabled: true, renewalRequired: false, session: {
      actorId, role: "customer", familyId, sessionExpiresAt: new Date(Date.now() + 60000).toISOString(),
    } };
  };
  const identity = { configured: () => true, observe: current, renew: current };
  const visit = createDirectCustomerOwner(identity);
  await assert.rejects(visit.acquireSession(signal(), actorId), { code: "UNAUTHORIZED" });
  assert.equal(observations, 0);
  const bound = await visit.acquireSession(signal());
  assert.equal(bound.familyId, first);
  assert.equal((await visit.verifySession(signal(), actorId)).familyId, first);
  assert.equal((await visit.acquireSession(signal(), actorId)).familyId, first);
  enabled = false;
  await assert.rejects(visit.acquireSession(signal(), actorId), { code: "OWNER_UNAVAILABLE" });
  enabled = true;
  familyId = second;
  await assert.rejects(visit.acquireSession(signal(), actorId), { code: "UNAUTHORIZED" });
  await assert.rejects(visit.acquireSession(signal()), { code: "UNAUTHORIZED" });
  await assert.rejects(visit.verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
  const next = createDirectCustomerOwner(identity);
  assert.equal((await next.acquireSession(signal())).familyId, second);
});

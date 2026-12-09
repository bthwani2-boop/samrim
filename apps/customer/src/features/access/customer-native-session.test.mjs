import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { isIdentityActorId, isIdentityCredential, isolatedIdentityStorageOrigin, identityOperations as ops } from "@bthwani/identity";
import { createCustomerNativeSession } from "./customer-native-session.ts";

const token = n => Buffer.alloc(32, n).toString("base64url");
const access = token(1);
const refresh = token(2);
const nextAccess = token(3);
const nextRefresh = token(4);
const ticket = "f".repeat(48);
const actor = "fixture-customer-a";
const familyId = "01234567-89ab-4def-8123-456789abcdef";
const expiry = seconds => new Date(Date.now() + seconds * 1000).toISOString();
const session = (seconds = 600, actorId = actor, role = "customer") => ({ actorId, role, sessionExpiresAt: expiry(seconds) });
const signal = () => new AbortController().signal;

async function fixture(t) {
  const calls = [];
  let live = access;
  let family = refresh;
  let verified = session();
  let outage = false;
  let rotatedActor = actor;
  let revokeFailure = false;
  let enrollFailure = false;
  let issuedRole = "customer", grantSeconds = 3600;
  let familyActor = actor, familyRole = "customer", activeFamilyId = familyId;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const key = req.headers.authorization?.slice(7);
    calls.push({ path: req.url, method: req.method, key });
    const json = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    const empty = () => { res.writeHead(204, { "Cache-Control": "no-store" }); res.end(); };
    const denied = () => { res.setHeader("WWW-Authenticate", 'Bearer realm="identity"'); return json(401, { error: "UNAUTHORIZED" }); };
    if (outage) return json(503, { error: "OWNER_UNAVAILABLE" });
    switch (req.url) {
      case ops.issueCustomerPhoneChallenge.path:
        return json(201, { ticket });
      case ops.verifyCustomerPhoneChallenge.path:
        live = access; activeFamilyId = null; verified = session(600, actor, issuedRole);
        return json(200, { accessToken: live, sessionExpiresAt: verified.sessionExpiresAt });
      case ops.establishPersistentIdentitySession.path:
        if (enrollFailure) return json(503, { error: "OWNER_UNAVAILABLE" });
        if (key !== live) return denied();
        family = refresh; familyActor = verified.actorId; familyRole = verified.role; activeFamilyId = familyId;
        return json(201, { familyId: activeFamilyId, refreshToken: family, refreshExpiresAt: expiry(grantSeconds) });
      case ops.getVerifiedIdentitySession.path:
        if (req.method === "GET") {
          if (key !== live) return denied();
          return json(200, req.headers["x-session-view"] === "persistent" && activeFamilyId ? { ...verified, familyId: activeFamilyId } : verified);
        }
        if (key !== live) return denied();
        live = null; return empty();
      case ops.rotatePersistentIdentitySession.path: {
        if (key !== family) return denied();
        const expected = req.headers["x-session-context"];
        if (expected !== familyRole + ":" + encodeURIComponent(familyActor) + ":" + activeFamilyId) {
          return json(409, { error: "SESSION_CONTEXT_CHANGED" });
        }
        if (req.method === "DELETE") {
          if (revokeFailure) return json(503, { error: "OWNER_UNAVAILABLE" });
          family = null; live = null; activeFamilyId = null; return empty();
        }
        live = nextAccess; family = nextRefresh; verified = session(600, rotatedActor);
        familyRole = verified.role;
        return json(200, { familyId: activeFamilyId, accessToken: live, refreshToken: family,
          sessionExpiresAt: verified.sessionExpiresAt, refreshExpiresAt: expiry(3600) });
      }
      default: return json(404, { error: "NOT_FOUND" });
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = "http://127.0.0.1:" + server.address().port;
  return { origin, calls, grantSeconds: n => { grantSeconds = n; }, short: () => { verified = session(60); },
    outage: value => { outage = value; }, actor: value => { rotatedActor = value; },
    wrongRole: () => { verified = session(600, actor, "merchant"); },
    foreignFamily: (id, role = "customer") => { familyActor = id; familyRole = role; },
    revokeFailure: value => { revokeFailure = value; }, enrollFailure: value => { enrollFailure = value; },
    issuedRole: value => { issuedRole = value; }, retire: () => { live = null; family = null; },
    current: () => live, family: () => family };
}

const accessKey = "bthwani.customer.synthetic-identity.v1";
const refreshKey = accessKey + ".refresh.v1";
const pendingKey = accessKey + ".pending.v1";
const bindingKey = accessKey + ".binding.v1";
function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  let failWrite = null;
  const store = { get: async key => values.get(key) ?? null,
    put: async (key, value) => { if (key === failWrite) throw new Error("synthetic storage failure"); values.set(key, value); },
    remove: async key => { values.delete(key); } };
  return { store, values, fail: key => { failWrite = key; } };
}
test("native installed-session read rejects cancellation and expiration during final storage observation", async t => {
  for (const operation of ["read", "owner-read"]) {
    for (const invalidation of ["cancelled", "expired"]) {
      await t.test(operation + " " + invalidation, async st => {
        const f = await fixture(st);
        const local = storage({ [accessKey]: access, [refreshKey]: refresh,
          [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor, familyId }) });
        const original = [...local.values];
        const clock = Date.now();
        let observedNow = clock;
        st.mock.method(Date, "now", () => observedNow);
        const controller = new AbortController();
        const get = local.store.get;
        local.store.get = async key => {
          const value = await get(key);
          if (key === bindingKey && f.calls.length === 1) {
            if (invalidation === "cancelled") controller.abort();
            else observedNow = clock + 601_000;
          }
          return value;
        };
        const native = createCustomerNativeSession(local.store, f.origin);
        let dispatched = false;
        const result = operation === "read" ? native.read(controller.signal)
          : native.withRead(controller.signal, async () => { dispatched = true; return { actorId: actor }; }, actor);
        await assert.rejects(result, invalidation === "cancelled" ? { name: "AbortError" } : /OWNER_RESPONSE_STALE/);
        assert.equal(dispatched, false);
        assert.deepEqual(f.calls.map(({ path, method }) => ({ path, method })), [
          { path: ops.getVerifiedIdentitySession.path, method: "GET" },
        ]);
        assert.deepEqual([...local.values], original);
      });
    }
  }
});

test("native unbound prior credentials remain untouched and never reach a different origin", async t => {
  const owner = await fixture(t);
  const old = storage({ [accessKey]: access, [refreshKey]: refresh });
  const native = createCustomerNativeSession(old.store, owner.origin);
  await assert.rejects(native.read(signal()), /OWNER_UNAVAILABLE/);
  await assert.rejects(native.signOut(signal(), actor), /OWNER_UNAVAILABLE/);
  assert.equal(old.values.get(accessKey), access);
  assert.equal(old.values.get(refreshKey), refresh);
  assert.equal(owner.calls.length, 0);
  for (const raw of ["https://example.invalid:1234", "http://127.0.0.1", "http://127.0.0.1:8080/", "http://u@localhost:8080"]) {
    assert.equal(isolatedIdentityStorageOrigin(raw), null);
    const rejected = createCustomerNativeSession(storage().store, raw);
    assert.deepEqual(await rejected.read(signal()), { enabled: false, session: null });
    await assert.rejects(rejected.requestCode("+967770000001", signal()), /OWNER_UNAVAILABLE/);
  }
});

test("native persistent enrollment, cold read, rotation, stale owner result and durable logout", async t => {
  const owner = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, owner.origin);
  assert.equal(await native.requestCode("+967770000001", signal()), ticket);
  assert.equal((await native.verify(ticket, "123456", signal())).actorId, actor);
  assert.equal(local.values.get(accessKey), access);
  assert.equal(local.values.get(refreshKey), refresh);
  assert.equal(local.values.has(pendingKey), false);
  assert.equal(JSON.parse(local.values.get(bindingKey)).actorId, actor);
  const cold = createCustomerNativeSession(local.store, owner.origin);
  assert.equal((await cold.read(signal())).session.actorId, actor);
  owner.short();
  assert.equal((await cold.read(signal())).session.actorId, actor);
  assert.equal(local.values.get(accessKey), nextAccess);
  assert.equal(local.values.get(refreshKey), nextRefresh);
  assert.deepEqual(await cold.withRead(signal(), async () => ({ actorId: "fixture-other" })), { kind: "unavailable" });
  let resolve;
  let entered;
  const started = new Promise(done => { entered = done; });
  const late = cold.withRead(signal(), () => { entered(); return new Promise(done => { resolve = done; }); }, actor);
  await started;
  await cold.signOut(signal(), actor);
  resolve({ actorId: actor });
  assert.deepEqual(await late, { kind: "signed-out" });
  assert.equal(local.values.size, 0);
  assert.equal(owner.family(), null);
});

test("native storage write failure and unconfirmed logout cannot admit a session", async t => {
  const owner = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, owner.origin);
  local.fail(refreshKey);
  await assert.rejects(native.verify(ticket, "123456", signal()), /storage failure/);
  assert.equal(owner.family(), null);
  assert.equal(local.values.size, 0);
  local.fail(null);
  await native.verify(ticket, "123456", signal());
  owner.revokeFailure(true);
  await assert.rejects(native.signOut(signal(), actor));
  assert.equal(local.values.get(pendingKey), "sign-out");
  await assert.rejects(createCustomerNativeSession(local.store, owner.origin).read(signal()));
  owner.revokeFailure(false);
  assert.equal((await native.read(signal())).session, null);
  assert.equal(local.values.size, 0);
});

test("Customer native refuses a foreign live short-lived bearer before rotation or recovery", async t => {
  const owner = await fixture(t);
  owner.short();
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: owner.origin, actorId: "fixture-other" }) });
  const native = createCustomerNativeSession(local.store, owner.origin);
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(owner.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(owner.current(), access);
  assert.equal(owner.family(), refresh);
  assert.equal(local.values.size, 3);
  local.values.set(pendingKey, "sign-out");
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(owner.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(owner.current(), access);
  assert.equal(owner.family(), refresh);
  assert.equal(local.values.size, 4);
});

test("native rotation to a different actor is rejected and quarantined", async t => {
  const owner = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, owner.origin);
  await native.verify(ticket, "123456", signal());
  owner.short(); owner.actor("fixture-other");
  await assert.rejects(native.read(signal()));
  assert.equal(owner.family(), null);
  assert.equal(local.values.get(pendingKey), "refreshing");
  assert.equal((await native.read(signal())).session, null);
});

test("native rejects malformed stored bindings and unknown recovery markers without dispatch or deletion", async t => {
  const f = await fixture(t);
  const base = { [accessKey]: access, [refreshKey]: refresh, [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) };
  for (const change of [
    { [bindingKey]: JSON.stringify({origin:f.origin, actorId:"\u0634".repeat(65)}) },
    { [bindingKey]: JSON.stringify({origin:f.origin, actorId:"a\u0000b"}) },
    { [accessKey]: "" }, { [accessKey]: access.slice(0,-1)+"B" },
    { [pendingKey]: "unknown-marker" },
  ]) {
    const local = storage({ ...base, ...change });
    const before = [...local.values];
    const native = createCustomerNativeSession(local.store, f.origin);
    await assert.rejects(native.read(signal()), /OWNER_UNAVAILABLE|SIGN_OUT_REQUIRED/);
    await assert.rejects(native.signOut(signal(), actor), /OWNER_UNAVAILABLE|SIGN_OUT_REQUIRED/);
    assert.deepEqual([...local.values], before);
    assert.equal(f.calls.length, 0);
  }
});

test("native requires acknowledged quarantine before a credential command", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  local.store.put = async (key, value) => { if (key !== pendingKey) await put(key, value); };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).verify(ticket, "123456", signal()));
  assert.equal(f.calls.length, 0);
  assert.equal(local.values.size, 0);
});

test("native rejects a received session until its exact storage handoff is acknowledged", async t => {
  const f = await fixture(t);
  const local = storage();
  const remove = local.store.remove;
  local.store.remove = async key => { if (key !== pendingKey) await remove(key); };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).verify(ticket, "123456", signal()));
  assert.equal(f.family(), null);
  assert.equal(f.current(), null);
  assert.equal(local.values.get(pendingKey), "issuing");
});

test("native rejects malformed expected context before Identity or DSH reads", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: JSON.stringify({origin:f.origin, actorId:actor}) });
  const native = createCustomerNativeSession(local.store, f.origin);
  for (const invalid of ["", "a\u0000b", "\u0634".repeat(65), "a ", "\ud800"]) {
    assert.deepEqual(await native.withRead(signal(), () => assert.fail("unexpected dispatch"), invalid), {kind:"unavailable"});
  }
  assert.equal(f.calls.length, 0);
});

test("native cannot confirm logout when a credential removal is unacknowledged", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: JSON.stringify({origin:f.origin, actorId:actor}) });
  const remove = local.store.remove;
  local.store.remove = async key => { if (key !== refreshKey) await remove(key); };
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(signal(), actor));
  assert.equal(f.family(), null);
  assert.equal(local.values.get(refreshKey), refresh);
  assert.equal(local.values.get(pendingKey), "sign-out");
  assert.equal(JSON.parse(local.values.get(bindingKey)).actorId, actor);
  local.store.remove = remove;
  assert.equal((await native.read(signal())).session, null);
  assert.equal(local.values.size, 0);
});

test("Identity public predicates admit exactly owner opaque credentials and UTF-8 actors", () => {
  assert.equal(isIdentityCredential(access), true);
  for (const value of [null, 123, "", access + "\n", access.slice(0,-1) + "B", access.slice(1)]) assert.equal(isIdentityCredential(value), false);
  for (const value of ["\ufeff", "\u0634".repeat(64), "a%b"]) assert.equal(isIdentityActorId(value), true);
  for (const value of [null, "", "\u0634".repeat(65), "\u0085a", "\ud800", "a "]) assert.equal(isIdentityActorId(value), false);
});

test("native disabled and foreign storage snapshots never dispatch", async t => {
  const f = await fixture(t);
  for (const origin of [undefined, "not a URL", "ftp://127.0.0.1:18101", "http://127.0.0.1"]) assert.equal(isolatedIdentityStorageOrigin(origin), null);
  assert.equal(isolatedIdentityStorageOrigin("https://10.0.2.2:18101"), "https://10.0.2.2:18101");
  const disabled = createCustomerNativeSession(storage().store, null);
  assert.deepEqual(await disabled.read(signal()), {enabled:false,session:null});
  assert.deepEqual(await disabled.withRead(signal(), () => assert.fail("disabled")), {kind:"unavailable"});
  await assert.rejects(disabled.requestCode("+967770000001", signal()), /OWNER_UNAVAILABLE/);
  await assert.rejects(disabled.signOut(signal(), actor), /OWNER_UNAVAILABLE/);
  const binding = JSON.stringify({origin:f.origin,actorId:actor});
  for (const raw of ["{", "null", "{}", JSON.stringify({origin:123,actorId:actor}), JSON.stringify({origin:"http://localhost:18101",actorId:actor})]) {
    const local = storage({[bindingKey]:raw});
    await assert.rejects(createCustomerNativeSession(local.store, f.origin).read(signal()), /OWNER_UNAVAILABLE/);
    assert.equal(local.values.get(bindingKey), raw);
  }
  const active = createCustomerNativeSession(storage({[accessKey]:access,[refreshKey]:refresh,[bindingKey]:binding}).store,f.origin);
  await assert.rejects(active.requestCode("+967770000001",signal()), /SIGN_OUT_REQUIRED/);
  await assert.rejects(active.verify(ticket,"123456",signal()), /SIGN_OUT_REQUIRED/);
  assert.equal(f.calls.length,0);
});

test("entry reconciles an incomplete bound Customer generation through its original owner", async t => {
  for (const missing of [accessKey, refreshKey]) {
    await t.test(missing, async child => {
      const f = await fixture(child);
      const local = storage({ [accessKey]: access, [refreshKey]: refresh,
        [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor, familyId }) });
      local.values.delete(missing);
      assert.deepEqual(await createCustomerNativeSession(local.store, f.origin).read(signal()), { enabled: true, session: null });
      assert.equal(local.values.size, 0);
      assert.equal(f.current(), null);
      assert.deepEqual(f.calls.map(({ method, path }) => [method, path]), missing === accessKey
        ? [["DELETE", ops.revokePersistentIdentitySession.path]]
        : [["GET", ops.getVerifiedIdentitySession.path], ["DELETE", ops.getVerifiedIdentitySession.path]]);
    });
  }
});

test("native verified read returns an exact current result; renewal remains independent of settlement", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store,f.origin);
  assert.deepEqual(await native.withRead(signal(), () => assert.fail("signed out")), {kind:"signed-out"});
  await native.verify(ticket,"123456",signal());
  assert.deepEqual(await native.withRead(signal(), () => assert.fail("foreign actor"),"foreign"), {kind:"signed-out"});
  const result = await native.withRead(signal(), async (bearer, verifiedActor) => {assert.equal(bearer,access);assert.equal(verifiedActor,actor);return {actorId:actor};},actor);
  assert.equal((await native.withRead(signal(), async (bearer, verifiedActor) => {assert.equal(bearer,access);assert.equal(verifiedActor,actor);return {actorId:actor};})).kind,"ready");
  assert.equal(result.kind,"ready");
  assert.deepEqual(result.value,{actorId:actor});
  assert.ok(result.expiresAt > Date.now());
  const rotated = await native.withRead(signal(), async () => {f.short();return {actorId:actor};},actor);
  assert.equal(rotated.kind,"ready");
  assert.equal(local.values.get(accessKey),access);
  await native.read(signal());
  assert.equal(local.values.get(accessKey),nextAccess);
  f.retire();
  assert.equal((await native.read(signal())).session,null);
  assert.equal(local.values.size,0);
  await native.signOut(signal(), actor);
});

test("late native peer settlement never renews or retires a credential family", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, f.origin);
  await native.verify(ticket, "123456", signal());
  const writes = () => f.calls.filter(c => c.method !== "GET").length;
  const before = writes();
  const original = [...local.values];
  const observed = await native.withRead(signal(), async () => {
    f.short();
    return { actorId: actor };
  }, actor);
  assert.equal(observed.kind, "ready");
  assert.equal(writes(), before);
  assert.deepEqual([...local.values], original);
  assert.equal(f.family(), refresh);
  await native.read(signal());
  assert.equal(f.family(), nextRefresh);
});

test("Customer late settlement rejects replacement credential pairs and elapsed expiry without side effects", async t => {
  for (const scenario of ["replacement", "elapsed"]) {
    await t.test(scenario, async st => {
      const f = await fixture(st);
      const local = storage();
      const wallStart = Date.now();
      let wall = wallStart, mono = 0;
      st.mock.method(Date, "now", () => wall);
      st.mock.method(performance, "now", () => mono);
      const native = createCustomerNativeSession(local.store, f.origin);
      await native.verify(ticket, "123456", signal());
      const writes = f.calls.filter(c => c.method !== "GET").length;
      const result = await native.withRead(signal(), async () => {
        if (scenario === "replacement") local.values.set(refreshKey, nextRefresh);
        else { mono = 601_000; wall = wallStart - 1000; }
        return { actorId: actor };
      }, actor);
      assert.deepEqual(result, { kind: "unavailable" });
      assert.equal(f.calls.filter(c => c.method !== "GET").length, writes);
      assert.equal(local.values.get(refreshKey), scenario === "replacement" ? nextRefresh : refresh);
      assert.equal(local.values.get(accessKey), access);
      assert.equal(f.family(), refresh);
    });
  }
});

test("native refresh must acknowledge its marker before any rotation and preserve the exact family", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store,f.origin);
  await native.verify(ticket,"123456",signal());
  const put = local.store.put;
  local.store.put = async (key,value) => {if(key !== pendingKey) await put(key,value);};
  f.short();
  await assert.rejects(native.read(signal()), /OPERATION_RESULT_UNKNOWN/);
  assert.equal(f.calls.filter(c => c.path === ops.rotatePersistentIdentitySession.path && c.method === "POST").length,0);
  assert.equal(local.values.get(refreshKey),refresh);
  assert.equal(f.family(),refresh);
});

test("native handoff with a lost credential write rejects the receipt and compensates", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  local.store.put = async (key,value) => {if(key !== refreshKey) await put(key,value);};
  await assert.rejects(createCustomerNativeSession(local.store,f.origin).verify(ticket,"123456",signal()), /OPERATION_RESULT_UNKNOWN/);
  assert.equal(f.family(),null);
  assert.equal(local.values.size,0);
});

test("native uncertain compensation retains exact received family until confirmed recovery", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  let first = true;
  local.store.put = async (key,value) => {
    if(key === refreshKey && first){first=false;throw Error("synthetic storage failure");}
    await put(key,value);
  };
  f.revokeFailure(true);
  const native = createCustomerNativeSession(local.store,f.origin);
  await assert.rejects(native.verify(ticket,"123456",signal()), /storage failure/);
  assert.equal(local.values.get(accessKey),access);
  assert.equal(local.values.get(refreshKey),refresh);
  assert.equal(local.values.get(pendingKey),"issuing");
  assert.equal(f.family(),refresh);
  f.revokeFailure(false);
  assert.equal((await native.read(signal())).session,null);
  assert.equal(local.values.size,0);
});

test("native rejects wrong-role issued receipt and cancellation before dispatch", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store,f.origin);
  await assert.rejects(native.verify(ticket,"123456",AbortSignal.abort()));
  assert.equal(f.calls.length,0);
  f.issuedRole("merchant");
  await assert.rejects(native.verify(ticket,"123456",signal()), /OWNER_RESPONSE_INVALID/);
  assert.equal(local.values.size,0);
  assert.equal(f.current(),null);
});

test("native storage acknowledgements resolve reported failures only by exact readback", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  const remove = local.store.remove;
  local.store.put = async (key,value) => {
    await put(key,value);
    if (key === pendingKey) throw Error("synthetic lost write acknowledgement");
  };
  local.store.remove = async key => {
    await remove(key);
    if (key === pendingKey) throw Error("synthetic lost removal acknowledgement");
  };
  const native = createCustomerNativeSession(local.store,f.origin);
  assert.equal((await native.verify(ticket,"123456",signal())).actorId,actor);
  assert.equal(local.values.has(pendingKey),false);
  await put(bindingKey,JSON.stringify({origin:f.origin,actorId:"different-actor"}));
  await assert.rejects(native.read(signal()), /OWNER_RESPONSE_STALE/);
  assert.equal(local.values.get(accessKey),access);
  await put(bindingKey,JSON.stringify({origin:f.origin,actorId:actor}));
  await native.signOut(signal(), actor);
  assert.equal(local.values.size,0);
  assert.equal(f.family(),null);
});

test("native owner failure is retained only after current Identity readback", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, f.origin);
  await native.verify(ticket, "123456", signal());
  const failure = new Error("synthetic owner denial or unknown operation outcome");
  const count = () => f.calls.filter(call => call.path === ops.getVerifiedIdentitySession.path && call.method === "GET").length;
  const before = count();
  const refusal = await native.withRead(signal(), async () => { f.short(); throw failure; }, actor);
  assert.equal(refusal.kind, "settled-error");
  assert.equal(refusal.error, failure);
  assert.ok(refusal.expiresAt > Date.now() && refusal.expiresAt <= Date.now() + 60000);
  assert.ok(count() >= before + 2);
  assert.equal((await native.withRead(signal(), async () => ({ actorId: actor }), actor)).kind, "ready");
  assert.deepEqual(await native.withRead(signal(), async () => ({ actorId: "other" }), actor), { kind: "unavailable" });
  assert.deepEqual(await native.withRead(signal(), async () => {
    f.retire();
    throw failure;
  }, actor), { kind: "signed-out" });
  assert.ok(local.values.has(accessKey));
  assert.equal((await native.read(signal())).session, null);
  assert.equal(local.values.size, 0);
});

test("verified logout rejects a stale native actor without changing storage or Identity", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) });
  const before = [...local.values];
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(signal(), "fixture-other"), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.deepEqual([...local.values], before);
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.current(), access);
  assert.equal(f.family(), refresh);
});

test("native logout retires refresh-only or expired access with the bound actor and role", async t => {
  for (const savedAccess of [undefined, token(6)]) {
    const f = await fixture(t);
    const binding = JSON.stringify({ origin: f.origin, actorId: actor, familyId });
    const local = storage({ [refreshKey]: refresh, [bindingKey]: binding,
      ...(savedAccess === undefined ? {} : { [accessKey]: savedAccess }) });
    const native = createCustomerNativeSession(local.store, f.origin);
    f.foreignFamily("fixture-other");
    await assert.rejects(native.signOut(signal(), actor), { code: "CUSTOMER_CONTEXT_CHANGED" });
    assert.equal(local.values.get(refreshKey), refresh);
    assert.equal(f.family(), refresh);
    f.foreignFamily(actor);
    await native.signOut(signal(), actor);
    assert.equal(local.values.size, 0);
    assert.equal(f.family(), null);
    assert.ok(!f.calls.some(c => c.method === "POST"));
  }
});

test("verified native logout rechecks the actual owner, cancellation and exact credential snapshot", async t => {
  const f = await fixture(t);
  const binding = JSON.stringify({ origin: f.origin, actorId: actor });
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: binding });
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(AbortSignal.abort(), actor));
  await assert.rejects(native.signOut(signal(), undefined), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(f.calls.length, 0);
  f.wrongRole();
  await assert.rejects(native.signOut(signal(), actor), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(local.values.has(pendingKey), false);
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("verified native logout rejects a changed snapshot before creating a recovery marker", async t => {
  const f = await fixture(t);
  const binding = JSON.stringify({ origin: f.origin, actorId: actor });
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: binding });
  const get = local.store.get;
  let reads = 0;
  local.store.get = async key => {
    if (key === accessKey && ++reads === 2) local.values.set(bindingKey,
      JSON.stringify({ origin: f.origin, actorId: "fixture-other" }));
    return get(key);
  };
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(signal(), actor), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(local.values.has(pendingKey), false);
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("native recovery never retires another actor or role under any installed marker", async t => {
  for (const marker of ["issuing", "refreshing", "owner-denied", "sign-out"]) {
    for (const [id, role] of [["fixture-other", "customer"], [actor, "merchant"]]) {
      const f = await fixture(t);
      f.foreignFamily(id, role);
      const local = storage({ [accessKey]: access, [refreshKey]: refresh,
        [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }), [pendingKey]: marker });
      const before = [...local.values];
      const native = createCustomerNativeSession(local.store, f.origin);
      await assert.rejects(native.read(signal()), { code: "CUSTOMER_CONTEXT_CHANGED" });
      assert.deepEqual([...local.values], before);
      assert.equal(f.family(), refresh);
      assert.equal(f.current(), access);
      assert.equal(f.calls.filter(c => c.method === "DELETE" && c.path === ops.getVerifiedIdentitySession.path).length, 0);
    }
  }
});

test("native rejected rotation cannot retire a foreign family on the next passive read", async t => {
  const f = await fixture(t);
  f.short();
  f.foreignFamily("fixture-other");
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) });
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.read(signal()), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(local.values.get(pendingKey), "refreshing");
  const retained = [...local.values];
  await assert.rejects(native.read(signal()), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.deepEqual([...local.values], retained);
  assert.equal(f.family(), refresh);
  assert.equal(f.current(), access);
  assert.equal(f.calls.filter(c => c.method === "POST").length, 1);
  assert.equal(f.calls.filter(c => c.method === "DELETE" && c.path === ops.getVerifiedIdentitySession.path).length, 0);
});

test("native recovery rechecks installed credentials before dispatch and before removal", async t => {
  for (const phase of ["before dispatch", "after owner retirement"]) {
    await t.test(phase, async st => {
      const f = await fixture(st);
      const local = storage({ [accessKey]: access, [refreshKey]: refresh,
        [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }), [pendingKey]: "refreshing" });
      const get = local.store.get;
      const nextBinding = JSON.stringify({ origin: f.origin, actorId: "fixture-other" });
      let changed = false;
      local.store.get = async key => {
        if (!changed && (phase === "before dispatch" ? f.calls.some(c => c.method === "GET") :
            f.calls.some(c => c.method === "DELETE"))) {
          changed = true;
          local.values.set(bindingKey, nextBinding);
          local.values.set(accessKey, nextAccess);
          local.values.set(refreshKey, nextRefresh);
        }
        return get(key);
      };
      await assert.rejects(createCustomerNativeSession(local.store, f.origin).read(signal()), { code: "OWNER_RESPONSE_STALE" });
      assert.equal(local.values.get(bindingKey), nextBinding);
      assert.equal(local.values.get(accessKey), nextAccess);
      assert.equal(local.values.get(refreshKey), nextRefresh);
      assert.equal(local.values.get(pendingKey), "refreshing");
      assert.equal(f.calls.filter(c => c.method === "DELETE").length, phase === "before dispatch" ? 0 : 1);
      assert.equal(f.family(), phase === "before dispatch" ? refresh : null);
    });
  }
});

test("native recovery retires a matching family once without a second access revocation", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }), [pendingKey]: "refreshing" });
  assert.equal((await createCustomerNativeSession(local.store, f.origin).read(signal())).session, null);
  assert.equal(local.values.size, 0);
  assert.equal(f.family(), null);
  assert.equal(f.current(), null);
  const writes = f.calls.filter(c => c.method !== "GET");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, ops.revokePersistentIdentitySession.path);
});

test("Customer retirement cannot remove a successor installed between credential deletions", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) });
  const successor = new Map([[accessKey, nextAccess],
    [bindingKey, JSON.stringify({ origin: f.origin, actorId: "replacement-actor" })]]);
  const remove = local.store.remove;
  local.store.remove = async key => {
    await remove(key);
    if (key === refreshKey) for (const [name, value] of successor) local.values.set(name, value);
  };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).signOut(signal(), actor),
    { code: "OPERATION_RESULT_UNKNOWN" });
  for (const [key, value] of successor) assert.equal(local.values.get(key), value);
  assert.equal(local.values.get(pendingKey), "sign-out");
});

test("native renewal cancellation during durable quarantine prevents owner rotation", async t => {
  const f = await fixture(t);
  f.short();
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) });
  const controller = new AbortController();
  const put = local.store.put;
  local.store.put = async (key, value) => {
    await put(key, value);
    if (key === pendingKey && value === "refreshing") controller.abort();
  };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).read(controller.signal));
  assert.equal(f.calls.filter(c => c.method === "POST" && c.path === ops.rotatePersistentIdentitySession.path).length, 0);
  assert.equal(local.values.get(accessKey), access);
  assert.equal(local.values.get(refreshKey), refresh);
  assert.equal(local.values.get(pendingKey), "refreshing");
});

test("expired Customer presentation after acknowledged issuance preserves the installed credential generation", async t => {
  const start = Date.now();
  let wall = start;
  t.mock.method(Date, "now", () => wall);
  const f = await fixture(t);
  const local = storage();
  const remove = local.store.remove;
  local.store.remove = async key => {
    await remove(key);
    if (key === pendingKey) wall = start + 601_000;
  };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).verify(ticket, "123456", signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(local.values.get(pendingKey), undefined);
  assert.equal(local.values.get(accessKey), access);
  assert.equal(local.values.get(refreshKey), refresh);
  assert.equal(f.current(), access);
  assert.equal(f.family(), refresh);
  assert.equal(f.calls.filter(c => c.method === "DELETE").length, 0);
});

test("Customer initial handoff refuses a refresh grant expired during storage before release", async t => {
  const start = Date.now();
  let wall = start, mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const f = await fixture(t);
  f.grantSeconds(1);
  const local = storage(), put = local.store.put;
  let released = false;
  local.store.put = async (key, value) => {
    await put(key, value);
    if (key === refreshKey) { mono += 1001; wall -= 10000; }
  };
  const remove = local.store.remove;
  local.store.remove = async key => {
    if (key === pendingKey && local.values.get(accessKey)) released = true;
    await remove(key);
  };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(released, false);
  assert.equal(f.family(), null);
  assert.equal(local.values.size, 0);
});

test("Customer issuance settles the actual owner after durable acknowledgement", async t => {
  for (const phase of ["refresh write", "marker release", "shortened receipt", "unavailable owner"]) {
    await t.test(phase, async st => {
      const f = await fixture(st);
      const local = storage();
      const put = local.store.put, remove = local.store.remove;
      local.store.put = async (key, value) => {
        await put(key, value);
        if (key === refreshKey && phase === "refresh write") f.retire();
      };
      local.store.remove = async key => {
        await remove(key);
        if (key !== pendingKey) return;
        if (phase === "marker release") f.retire();
        if (phase === "shortened receipt") f.short();
        if (phase === "unavailable owner") f.outage(true);
      };
      const native = createCustomerNativeSession(local.store, f.origin);
      if (phase === "shortened receipt") {
        const start = Date.now();
        const receipt = await native.verify(ticket, "123456", signal());
        assert.equal(receipt.actorId, actor);
        assert.ok(Date.parse(receipt.sessionExpiresAt) >= start + 60000 && Date.parse(receipt.sessionExpiresAt) < start + 120000);
      } else {
        await assert.rejects(native.verify(ticket, "123456", signal()), { code: phase === "unavailable owner" ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE" });
      }
      assert.equal(local.values.get(accessKey), access);
      assert.equal(local.values.get(refreshKey), refresh);
      assert.equal(local.values.has(pendingKey), false);
      assert.equal(f.calls.filter(c => c.method === "DELETE").length, 0, "acknowledged generation is not compensated");
      assert.equal(f.calls.filter(c => c.path === ops.verifyCustomerPhoneChallenge.path).length, 1);
      if (phase === "unavailable owner") {
        f.outage(false);
        assert.equal((await native.read(signal())).session.actorId, actor);
      }
    });
  }
});

test("Customer issuance cannot publish or compensate a replaced final storage generation", async t => {
  const f = await fixture(t);
  const local = storage(), get = local.store.get;
  let replaced = false;
  local.store.get = async key => {
    if (!replaced && key === pendingKey && f.calls.filter(c => c.method === "GET" && c.path === ops.getVerifiedIdentitySession.path).length === 2) {
      local.values.set(accessKey, nextAccess);
      local.values.set(refreshKey, nextRefresh);
      replaced = true;
    }
    return get(key);
  };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).verify(ticket, "123456", signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(replaced, true);
  assert.equal(local.values.get(accessKey), nextAccess);
  assert.equal(local.values.get(refreshKey), nextRefresh);
  assert.equal(local.values.has(pendingKey), false);
  assert.equal(f.calls.filter(c => c.method === "DELETE").length, 0);
  assert.equal(f.calls.filter(c => c.path === ops.verifyCustomerPhoneChallenge.path).length, 1);
});

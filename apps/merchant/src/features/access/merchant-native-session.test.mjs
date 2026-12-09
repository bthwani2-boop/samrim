import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { DshPublicError, isIsolatedDshOrigin, dshOperations as ops, readMerchantDSHStanding, readOrderPreparation } from "@bthwani/dsh";
import { identityOperations as ids, isolatedIdentityStorageOrigin, revokePersistentIdentitySession, verifyMerchantAdmission } from "@bthwani/identity";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";
import { createMerchantNativeSession } from "./merchant-native-session.ts";

const token = n => Buffer.alloc(32, n).toString("base64url");
const [customer, access, refresh, nextAccess, nextRefresh] = [1, 2, 3, 4, 5].map(token);
const actor = "fixture-merchant-a";
const other = "fixture-merchant-b";
const familyId = "01234567-89ab-4def-8123-456789abcdef";
const ticket = "a".repeat(48);
const signal = () => new AbortController().signal;
const expiry = n => new Date(Date.now() + n * 1000).toISOString();
const session = (role = "merchant", actorId = actor, seconds = 600) => ({ role, actorId, sessionExpiresAt: expiry(seconds) });
const key = "bthwani.merchant.synthetic-admission.v1";
const storage = (entries = []) => {
  const values = new Map(entries);
  return { values, get: async k => values.get(k) ?? null, put: async (k, v) => { values.set(k, v); }, remove: async k => { values.delete(k); } };
};

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
async function fixture(t, activeActor = actor) {
  const calls = [], commerce = [];
  let onVerified, onCustomerRevoke, unavailable = false;
  let live = access, family = refresh, customerLive = false, verified = session("merchant", activeActor);
  let familyActor = activeActor, familyRole = "merchant", activeFamilyId = familyId;
  let admission = "fresh", rotatedActor = actor, denyCommerce = false, revokeAfter = false, revokeFailure = false;
  let sourceRole = "customer", admittedActor = actor, customerRevoke = 204, accessRevoke = 204, issuedMerchantSeconds, grantSeconds = 3600;
  function json(res, status, value) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
  }
  function empty(res) { res.writeHead(204, { "Cache-Control": "no-store" }); res.end(); }
  const origin = await listen(t, async (req, res) => {
    for await (const _ of req) { /* drain the actual request */ }
    const bearer = req.headers.authorization?.slice(7);
    calls.push({ path: req.url, method: req.method, bearer });
    const denied = () => { res.setHeader("WWW-Authenticate", 'Bearer realm="identity"'); return json(res, 401, { error: "UNAUTHORIZED" }); };
    if (unavailable) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
    switch (req.url) {
      case ids.issueCustomerPhoneChallenge.path: return json(res, 201, { ticket });
      case ids.verifyCustomerPhoneChallenge.path:
        customerLive = true;
        return json(res, 200, { accessToken: customer, sessionExpiresAt: expiry(600) });
      case ids.getVerifiedIdentitySession.path:
        if (bearer === customer && customerLive) {
          if (req.method === "GET") return json(res, 200, session(sourceRole));
          onCustomerRevoke?.();
          if (customerRevoke === 503) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
          if (customerRevoke === 401) { customerLive = false; return denied(); }
          customerLive = false; return empty(res);
        }
        if (bearer !== live || !live) return denied();
        if (req.method === "GET") {
          onVerified?.();
          return json(res, 200, req.headers["x-session-view"] === "persistent" && activeFamilyId ? { ...verified, familyId: activeFamilyId } : verified);
        }
        if (accessRevoke === 503) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
        live = null; return empty(res);
      case ids.admitVerifiedCurrentCustomerAsMerchant.path:
        if (bearer !== customer || !customerLive) return denied();
        if (admission === "unknown") return json(res, 503, { error: "OWNER_UNAVAILABLE" });
        if (admission === "existing") return json(res, 409, { error: "ALREADY_PROVISIONED" });
        live = access; activeFamilyId = null; verified = session("merchant", admittedActor); return json(res, 201, { accessToken: live, sessionExpiresAt: issuedMerchantSeconds === undefined ? verified.sessionExpiresAt : expiry(issuedMerchantSeconds) });
      case ids.resumeVerifiedCurrentCustomerMerchantSession.path:
        if (bearer !== customer || !customerLive) return denied();
        live = access; activeFamilyId = null; verified = session("merchant", admittedActor); return json(res, 200, { accessToken: live, sessionExpiresAt: issuedMerchantSeconds === undefined ? verified.sessionExpiresAt : expiry(issuedMerchantSeconds) });
      case ids.establishPersistentIdentitySession.path:
        if (bearer !== live) return denied();
        family = refresh; activeFamilyId = familyId; return json(res, 201, { familyId: activeFamilyId, refreshToken: family, refreshExpiresAt: expiry(grantSeconds) });
      case ids.rotatePersistentIdentitySession.path: {
        if (bearer !== family || !family) return denied();
        const expected = req.headers["x-session-context"];
        if (expected !== familyRole + ":" + encodeURIComponent(familyActor) + ":" + activeFamilyId) return json(res, 409, { error: "SESSION_CONTEXT_CHANGED" });
        if (req.method === "DELETE") {
          if (revokeFailure) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
          family = null; live = null; activeFamilyId = null; return empty(res);
        }
        live = nextAccess; family = nextRefresh; verified = session("merchant", rotatedActor);
        return json(res, 200, { familyId: activeFamilyId, accessToken: live, refreshToken: family, sessionExpiresAt: verified.sessionExpiresAt, refreshExpiresAt: expiry(3600) });
      }
      default: return json(res, 404, { error: "NOT_FOUND" });
    }
  });
  const dsh = await listen(t, async (req, res) => {
    for await (const _ of req) { /* drain the actual request */ }
    commerce.push({ path: req.url, method: req.method, bearer: req.headers.authorization?.slice(7) });
    if (revokeAfter) live = null;
    if (denyCommerce) return json(res, 403, { code: "STORE_OPERATION_FORBIDDEN" });
    if (req.url === ops.listCurrentMerchantStores.path) return json(res, 200, { actorId: activeActor, stores: [] });
    if (req.url === ops.readOrderPreparation.path.replace("{storeID}", "store-a").replace("{orderID}", "order-" + "a".repeat(32))) return json(res, 404, { error: "NOT_FOUND" });
    return json(res, 404, { code: "NOT_FOUND" });
  });
  return { origin, dsh, calls, commerce, grantSeconds: n => { grantSeconds = n; }, onVerified: fn => { onVerified = fn; }, onCustomerRevoke: fn => { onCustomerRevoke = fn; }, issuedMerchantSeconds: value => { issuedMerchantSeconds = value; }, admission: v => { admission = v; },
    sourceRole: v => { sourceRole = v; }, admittedActor: v => { admittedActor = v; }, customerRevoke: v => { customerRevoke = v; }, accessRevoke: v => { accessRevoke = v; },
    short: () => { verified = session("merchant", actor, 60); }, rotateActor: v => { rotatedActor = v; },
    denyCommerce: () => { denyCommerce = true; }, revokeAfter: () => { revokeAfter = true; },
    outage: v => { unavailable = v; }, retire: () => { live = null; family = null; },
    revokeFailure: v => { revokeFailure = v; }, familyContext: (id, role) => { familyActor = id; familyRole = role; }, live: () => live, family: () => family };
}

test("role exchange never retries ambiguous first admission as reentry", async t => {
  const f = await fixture(t);
  f.admission("unknown");
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.calls.filter(c => c.path === ids.admitVerifiedCurrentCustomerAsMerchant.path).length, 1);
  assert.equal(f.calls.filter(c => c.path === ids.resumeVerifiedCurrentCustomerMerchantSession.path).length, 0);
  assert.equal(f.calls.filter(c => c.method === "DELETE" && c.bearer === customer).length, 1);
  f.admission("existing");
  assert.equal((await verifyMerchantAdmission(f.origin, ticket, "123456", signal())).session.actorId, actor);
  assert.equal(f.calls.filter(c => c.path === ids.resumeVerifiedCurrentCustomerMerchantSession.path).length, 1);
});

test("native device binding preserves legacy credentials without sending them", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh]]);
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.read(signal()), { code: "SESSION_BINDING_UNVERIFIED" });
  await assert.rejects(native.signOut(signal(), null), { code: "SESSION_BINDING_UNVERIFIED" });
  assert.equal(saved.values.get(key), access);
  assert.equal(f.calls.length, 0);
  for (const origin of ["https://localhost:1234", "http://foreign.invalid:1234", "http://localhost", "http://localhost:1234/"]) {
    assert.equal(isolatedIdentityStorageOrigin(origin, "http"), null);
    assert.equal(isIsolatedDshOrigin(origin, "local"), false);
  }
});

test("native session rejects foreign actor and late private results after signout", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin);
  assert.equal((await native.verify(ticket, "123456", signal())).actorId, actor);
  assert.deepEqual(JSON.parse(saved.values.get(key + ".binding.v1")), { actorId: actor, origin: f.origin, familyId });
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, () => assert.fail("foreign dispatch"), other), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal((await native.withSession("dsh", signal(), f.dsh, (a, o) => readMerchantDSHStanding(o, a, signal()), actor)).value.actorId, actor);
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { resume = resolve; });
  const inFlight = native.withSession("dsh", signal(), f.dsh, async () => { entered(); await held; return "late"; }, actor);
  await started;
  await native.signOut(signal(), actor);
  resume();
  await assert.rejects(inFlight, { code: "OWNER_RESPONSE_STALE" });
  assert.equal(saved.values.size, 0);
});

test("native failed refresh revocation stays quarantined and never switches actor", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin);
  await native.verify(ticket, "123456", signal());
  f.short(); f.rotateActor(other);
  await assert.rejects(native.read(signal()));
  assert.equal(saved.values.get(key + ".pending.v1"), "refreshing");
  assert.equal(saved.values.get(key), access);
  assert.equal((await native.read(signal())).session, null);
  assert.equal(saved.values.size, 0);
});

test("admission fails before role exchange for an aborted request or a wrong source role", async t => {
  const f = await fixture(t);
  const stopped = AbortSignal.abort();
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", stopped), { name: "AbortError" });
  assert.equal(f.calls.length, 0);
  f.sourceRole("merchant");
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.equal(f.calls.filter(c => c.path === ids.admitVerifiedCurrentCustomerAsMerchant.path).length, 0);
  assert.equal(f.calls.filter(c => c.method === "DELETE" && c.bearer === customer).length, 1);
});

test("admission rejects another actor and revokes both undelivered credentials", async t => {
  const f = await fixture(t);
  f.admittedActor(other);
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [access, customer]);
  assert.equal(f.live(), null);
});

test("unknown temporary credential revocation rejects handoff without retry; definite denial is sufficient", async t => {
  const f = await fixture(t);
  f.customerRevoke(503);
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()));
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer, access]);
  assert.equal(f.live(), null);
  f.customerRevoke(401);
  const result = await verifyMerchantAdmission(f.origin, ticket, "123456", signal());
  assert.equal(result.session.actorId, actor);
  assert.equal(result.bearer, access);
});

test("role exchange cannot deliver an expired Merchant session after temporary Customer revocation", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = await fixture(t);
  f.onCustomerRevoke(() => t.mock.timers.setTime(now + 601_000));
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer, access]);
  assert.equal(f.live(), null);
});

test("role exchange never extends the issued session lifetime with a longer verified receipt", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = await fixture(t);
  f.issuedMerchantSeconds(120);
  const receipt = await verifyMerchantAdmission(f.origin, ticket, "123456", signal());
  assert.equal(Date.parse(receipt.session.sessionExpiresAt), now + 120_000);
});

test("role exchange compensates when the shorter issued lifetime expires before handoff", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = await fixture(t);
  f.issuedMerchantSeconds(120);
  f.onCustomerRevoke(() => t.mock.timers.setTime(now + 121_000));
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer, access]);
  assert.equal(f.live(), null);
});

test("failed compensation cannot turn a rejected admission into a delivered session or trigger a second admission", async t => {
  const f = await fixture(t);
  f.admittedActor(other);
  f.customerRevoke(503);
  f.accessRevoke(503);
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [access, customer]);
  assert.equal(f.calls.filter(c => c.path === ids.admitVerifiedCurrentCustomerAsMerchant.path).length, 1);
  assert.equal(f.calls.filter(c => c.path === ids.resumeVerifiedCurrentCustomerMerchantSession.path).length, 0);
});

test("native owner dispatch rejects absent or malformed expected actor before any owner call", async t => {
  const f = await fixture(t);
  const native = createMerchantNativeSession(storage(), f.origin);
  await native.verify(ticket, "123456", signal());
  const calls = f.calls.length;
  for (const invalid of [undefined, null, "", " ", false, 123, {}, "\u0634".repeat(65), "a\u0000b", "\u0085a", "a ", "\ud800"]) {
    let dispatched = false;
    await assert.rejects(native.withSession("dsh", signal(), f.dsh, async () => {
      dispatched = true;
      return "private";
    }, invalid), { code: "MERCHANT_CONTEXT_CHANGED" });
    assert.equal(dispatched, false);
  }
  assert.equal(f.calls.length, calls);
  assert.equal(f.commerce.length, 0);
});

test("native isolated boundary admits only configured origins and starts signed out", async t => {
  const f = await fixture(t);
  for (const origin of [undefined, "", "not-an-origin", "http://localhost:1234/path", "http://localhost:1234?x=1"]) {
    assert.equal(isolatedIdentityStorageOrigin(origin, "http"), null);
    assert.equal(isIsolatedDshOrigin(origin, "local"), false);
    const disabled = createMerchantNativeSession(storage(), origin);
    assert.deepEqual(await disabled.read(signal()), { enabled: false, session: null });
    await assert.rejects(disabled.requestCode("+967770000001", signal()), { code: "OWNER_UNAVAILABLE" });
    await assert.rejects(disabled.withSession("dsh", signal(), f.dsh, () => assert.fail("unconfigured dispatch"), actor), { code: "OWNER_UNAVAILABLE" });
  }
  const shared = createMerchantNativeSession(storage(), f.origin);
  await assert.rejects(shared.withSession("dsh", signal(), f.origin, () => assert.fail("same owner dispatch"), actor), { code: "OWNER_UNAVAILABLE" });
  const native = createMerchantNativeSession(storage(), f.origin);
  assert.deepEqual(await native.read(signal()), { enabled: true, session: null });
  await native.signOut(signal(), actor);
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, () => assert.fail("signed-out dispatch"), actor), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 0);
  assert.equal(await native.requestCode("+967770000001", signal()), ticket);
  assert.deepEqual(f.calls.map(c => [c.method, c.path]), [["POST", ids.issueCustomerPhoneChallenge.path]]);
  await native.verify(ticket, "123456", signal());
  const count = f.calls.length;
  await assert.rejects(native.requestCode("+967770000001", signal()), { code: "SIGN_OUT_REQUIRED" });
  await assert.rejects(native.verify(ticket, "123456", signal()), { code: "SIGN_OUT_REQUIRED" });
  assert.equal(f.calls.length, count);
});

test("native storage rejects malformed and foreign snapshots without modifying them", async t => {
  const f = await fixture(t);
  const binding = JSON.stringify({ origin: f.origin, actorId: actor });
  for (const [entries, code] of [
    [[[key + ".binding.v1", "{"], [key, access]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", "null"]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", JSON.stringify({ origin: f.dsh, actorId: actor })], [key, access]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, extra: true })]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", binding], [key, "invalid"], [key + ".refresh.v1", refresh]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", binding], [key, access], [key + ".refresh.v1", "invalid"]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".pending.v1", "unrecognized"]], "SESSION_BINDING_UNVERIFIED"],
  ]) {
    const saved = storage(entries);
    const native = createMerchantNativeSession(saved, f.origin);
    await assert.rejects(native.read(signal()), { code });
    if (code === "SESSION_BINDING_UNVERIFIED") await assert.rejects(native.signOut(signal(), null), { code });
    assert.deepEqual([...saved.values], entries);
  }
  assert.equal(f.calls.length, 0);
});

test("entry reconciles an incomplete bound Merchant generation through its original owner", async t => {
  for (const missing of [key, key + ".refresh.v1"]) {
    await t.test(missing, async child => {
      const f = await fixture(child);
      const saved = storage([[key, access], [key + ".refresh.v1", refresh],
        [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, familyId })]]);
      saved.values.delete(missing);
      assert.deepEqual(await createMerchantNativeSession(saved, f.origin).read(signal()), { enabled: true, session: null });
      assert.equal(saved.values.size, 0);
      assert.equal(f.live(), null);
      assert.deepEqual(f.calls.map(({ method, path }) => [method, path]), missing === key
        ? [["DELETE", ids.revokePersistentIdentitySession.path]]
        : [["GET", ids.getVerifiedIdentitySession.path], ["DELETE", ids.getVerifiedIdentitySession.path]]);
    });
  }
});

test("native refresh rotates a single bound family across a restarted client", async t => {
  const f = await fixture(t);
  const saved = storage();
  const first = createMerchantNativeSession(saved, f.origin);
  await first.verify(ticket, "123456", signal());
  f.short();
  const second = createMerchantNativeSession(saved, f.origin);
  const reads = await Promise.all([second.read(signal()), second.read(signal())]);
  assert.ok(reads.every(x => x.enabled && x.session.actorId === actor));
  assert.equal(saved.values.get(key), nextAccess);
  assert.equal(saved.values.get(key + ".refresh.v1"), nextRefresh);
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.calls.filter(c => c.method === "POST" && c.path === ids.rotatePersistentIdentitySession.path).length, 1);
  await second.withSession("dsh", signal(), f.dsh, (bearer, origin) => readMerchantDSHStanding(origin, bearer, signal()), actor);
  assert.equal(f.commerce.at(-1).bearer, nextAccess);
  await second.signOut(signal(), actor);
  assert.equal(f.live(), null);
  assert.equal(f.family(), null);
  assert.equal(saved.values.size, 0);
});

test("native failed sign-out retains quarantine until the original owner confirms revocation", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin);
  await native.verify(ticket, "123456", signal());
  f.revokeFailure(true);
  await assert.rejects(native.signOut(signal(), actor));
  assert.equal(saved.values.get(key + ".pending.v1"), "sign-out");
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, () => assert.fail("quarantined dispatch"), actor));
  assert.equal(saved.values.get(key), access);
  assert.equal(f.commerce.length, 0);
  f.revokeFailure(false);
  assert.equal((await native.read(signal())).session, null);
  assert.equal(saved.values.size, 0);
  assert.equal(f.family(), null);
});

test("native handoff storage failure revokes issued family or retains the exact credentials in quarantine", async t => {
  const f = await fixture(t);
  for (const deny of [false, true]) {
    const saved = storage();
    const put = saved.put;
    let failed = false;
    saved.put = async (k, v) => {
      if (k === key && !failed) {
        failed = true;
        throw new Error("fixture storage unavailable");
      }
      return put(k, v);
    };
    f.revokeFailure(deny);
    const native = createMerchantNativeSession(saved, f.origin);
    await assert.rejects(native.verify(ticket, "123456", signal()), { message: "fixture storage unavailable" });
    assert.equal(failed, true);
    if (!deny) {
      assert.equal(saved.values.size, 0);
      assert.equal(f.family(), null);
    } else {
      assert.equal(saved.values.get(key + ".pending.v1"), "issuing");
      assert.equal(saved.values.get(key), access);
      assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
      await assert.rejects(native.read(signal()));
      f.revokeFailure(false);
      assert.equal((await native.read(signal())).session, null);
      assert.equal(saved.values.size, 0);
      assert.equal(f.family(), null);
    }
  }
});

test("native unacknowledged release cannot expose a session", async t => {
  const f = await fixture(t);
  const saved = storage();
  const remove = saved.remove;
  let fail = true;
  saved.remove = async k => {
    if (k === key + ".pending.v1" && fail) {
      fail = false;
      throw new Error("fixture release failure");
    }
    return remove(k);
  };
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(saved.values.size, 0);
  assert.equal(f.family(), null);
});

test("native post-dispatch rejection never returns a private read or confirms an uncertain write", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin);
  await native.verify(ticket, "123456", signal());
  const abort = new AbortController();
  await assert.rejects(native.withSession("dsh", abort.signal, f.dsh, async () => {
    abort.abort();
    return "unconfirmed";
  }, actor, true), { code: "OPERATION_RESULT_UNKNOWN" });
  f.revokeAfter();
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, (bearer, origin) =>
    readMerchantDSHStanding(origin, bearer, signal()), actor), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.commerce.length, 1);
});

test("native confirmed owner revocation clears the original family and never dispatches commerce", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin);
  await native.verify(ticket, "123456", signal());
  await revokePersistentIdentitySession(f.origin, refresh, { actorId: actor, role: "merchant", familyId }, signal());
  assert.equal(f.live(), null);
  assert.equal(f.family(), null);
  assert.deepEqual(await native.read(signal()), { enabled: true, session: null });
  assert.equal(saved.values.size, 0);
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, () => assert.fail("revoked dispatch"), actor), { code: "UNAUTHORIZED" });
  assert.equal(f.commerce.length, 0);
});

test("native cancellation before admission never contacts the owner or persists a pending command", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin);
  const stopped = AbortSignal.abort();
  await assert.rejects(native.read(stopped), { name: "AbortError" });
  await assert.rejects(native.requestCode("+967770000001", stopped), { name: "AbortError" });
  await assert.rejects(native.verify(ticket, "123456", stopped), { name: "AbortError" });
  await assert.rejects(native.withSession("dsh", stopped, f.dsh, () => assert.fail("aborted dispatch"), actor), { name: "AbortError" });
  assert.equal(saved.values.size, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.commerce.length, 0);
});

test("native owner verification rejects a stored binding for a different actor before commerce", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: other })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, () => assert.fail("foreign binding dispatch"), other), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.commerce.length, 0);
  assert.equal(saved.values.get(key), access);
  assert.equal(f.live(), access);
});


test("Merchant native binding rejects malformed actors without clearing or forwarding credentials", async t => {
  const f = await fixture(t);
  for (const invalid of ["a".repeat(129), "\u0634".repeat(65), "\u{1f600}".repeat(33), "a\u0000b", "\u0085a", "a ", "\ud800"]) {
    const entries = [[key, access], [key + ".refresh.v1", refresh], [key + ".binding.v1", JSON.stringify({origin:f.origin, actorId:invalid})]];
    const stored = storage(entries);
    await assert.rejects(createMerchantNativeSession(stored, f.origin).withSession("dsh", signal(), f.dsh, () => assert.fail("unexpected dispatch"), actor), {code:"SESSION_BINDING_UNVERIFIED"});
    assert.deepEqual([...stored.values], entries);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.commerce.length, 0);
});

test("Merchant native preserves a valid 128-byte actor starting with BOM", async t => {
  const actorId = "\ufeff" + "a".repeat(125);
  const f = await fixture(t, actorId);
  const stored = storage([[key, access], [key + ".refresh.v1", refresh], [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId, familyId })]]);
  const native = createMerchantNativeSession(stored, f.origin);
  assert.deepEqual((await native.withSession("dsh", signal(), f.dsh, (bearer, origin) => readMerchantDSHStanding(origin, bearer, signal()), actorId)).value, { actorId, stores: [] });
  assert.equal(f.commerce.length, 1);
  assert.equal(f.commerce[0].bearer, access);
});

test("Merchant native rechecks authority on rejected reads and writes", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  const refusal = new Error("owner rejection");
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, async () => { throw refusal; }, actor), e => e === refusal);
  const abort = new AbortController();
  await assert.rejects(native.withSession("dsh", abort.signal, f.dsh, async () => {
    abort.abort();
    throw refusal;
  }, actor, true), { code: "OPERATION_RESULT_UNKNOWN" });
  f.denyCommerce();
  f.revokeAfter();
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, (bearer, origin) =>
    readMerchantDSHStanding(origin, bearer, signal()), actor), { code: "OWNER_RESPONSE_STALE" });
});

test("Merchant settlement refuses a replacement credential pair under the same actor", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin);
  await native.verify(ticket, "123456", signal());
  const writes = f.calls.filter(c => c.method !== "GET").length;
  const replacement = Buffer.alloc(32, 77).toString("base64url");
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, async () => {
    saved.values.set(key + ".refresh.v1", replacement);
    return { actorId: actor };
  }, actor, true), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.calls.filter(c => c.method !== "GET").length, writes);
  assert.equal(saved.values.get(key + ".refresh.v1"), replacement);
  assert.equal(saved.values.get(key), access);
  assert.equal(f.family(), refresh);
});

test("Merchant native cannot begin credential issuance, rotation or logout without durable quarantine", async t => {
  const f = await fixture(t);
  const saved = storage();
  const put = saved.put;
  saved.put = async (k, v) => { if (k !== key + ".pending.v1") await put(k, v); };
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.calls.length, 0);
  await put(key, access);
  await put(key + ".refresh.v1", refresh);
  await put(key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor }));
  f.short();
  await assert.rejects(native.read(signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  await assert.rejects(native.signOut(signal(), actor), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
  assert.equal(saved.values.get(key), access);
});

test("Merchant native retains recovery marker and binding until credential deletion is acknowledged", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const remove = saved.remove;
  saved.remove = async k => { if (k !== key + ".refresh.v1") await remove(k); };
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.signOut(signal(), actor), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.family(), null);
  assert.equal(saved.values.get(key + ".pending.v1"), "sign-out");
  assert.ok(saved.values.has(key + ".binding.v1"));
  saved.remove = remove;
  assert.deepEqual(await native.read(signal()), { enabled: true, session: null });
  assert.equal(saved.values.size, 0);
});

test("Merchant native refuses a foreign live short-lived bearer before rotation", async t => {
  const f = await fixture(t);
  f.short();
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: other })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.live(), access);
  assert.equal(f.family(), refresh);
  assert.equal(saved.values.size, 3);
});

test("Merchant native recovery cannot revoke a live credential bound to another actor", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: other })],
    [key + ".pending.v1", "sign-out"]]);
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.live(), access);
  assert.equal(f.family(), refresh);
  assert.equal(saved.values.size, 4);
});

test("merchant verified logout rejects a stale native actor", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const before = [...saved.values];
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.signOut(signal(), other), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.deepEqual([...saved.values], before);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("merchant explicit installed recovery clears the same known incomplete native family", async t => {
  const f = await fixture(t);
  const saved = storage([[key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, familyId })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.signOut(signal(), actor), { code: "MERCHANT_CONTEXT_CHANGED" });
  await assert.rejects(native.signOut(signal(), undefined), { code: "MERCHANT_CONTEXT_CHANGED" });
  await assert.rejects(native.signOut(AbortSignal.abort(), null));
  assert.equal(f.calls.length, 0);
  await native.signOut(signal(), null);
  assert.equal(saved.values.size, 0);
  assert.equal(f.family(), null);
});

test("merchant verified logout rejects storage replacement before creating a marker", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const get = saved.get;
  let reads = 0;
  saved.get = async k => {
    if (k === key && ++reads === 2) saved.values.set(key + ".binding.v1",
      JSON.stringify({ origin: f.origin, actorId: other }));
    return get(k);
  };
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.signOut(signal(), actor), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("Merchant private receipts cannot extend the original session lifetime", async t => {
  for (const writing of [false, true]) {
    await t.test(writing ? "write uncertainty" : "read rejection", async child => {
      let now = Date.now();
      child.mock.method(Date, "now", () => now);
      const f = await fixture(child);
      const saved = storage([[key, access], [key + ".refresh.v1", refresh],
        [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, familyId })]]);
      const native = createMerchantNativeSession(saved, f.origin);
      let dispatched = 0;
      await assert.rejects(native.withSession("dsh", signal(), f.dsh, async () => {
        dispatched++;
        now += 600000;
        // A contradictory later owner receipt cannot extend a prior operation.
        f.short();
        return { actorId: actor };
      }, actor, writing), { code: writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE" });
      assert.equal(dispatched, 1);
      assert.equal(saved.values.get(key), access);
      assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
    });
  }
});

test("Merchant native private receipts reject storage changes during final owner readback", async t => {
  for (const writing of [false, true]) {
    await t.test(writing ? "write uncertainty" : "read rejection", async child => {
      const f = await fixture(child);
      const saved = storage([[key, access], [key + ".refresh.v1", refresh],
        [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, familyId })]]);
      const native = createMerchantNativeSession(saved, f.origin);
      await assert.rejects(native.withSession("dsh", signal(), f.dsh, async () => {
        f.onVerified(() => saved.values.set(key, nextAccess));
        return { actorId: actor };
      }, actor, writing), { code: writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE" });
      assert.equal(saved.values.get(key), nextAccess);
      assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
    });
  }
});

test("installed recovery cannot revoke a replaced snapshot after owner verification", async t => {
  const f = await fixture(t);
  const bindingKey = key + ".binding.v1";
  const refreshKey = key + ".refresh.v1";
  const pendingKey = key + ".pending.v1";
  const saved = storage([[key, access], [refreshKey, refresh],
    [bindingKey, JSON.stringify({ origin: f.origin, actorId: actor })], [pendingKey, "refreshing"]]);
  f.onVerified(() => {
    saved.values.set(key, nextAccess);
    saved.values.set(refreshKey, nextRefresh);
    saved.values.set(bindingKey, JSON.stringify({ origin: f.origin, actorId: other }));
  });
  await assert.rejects(createMerchantNativeSession(saved, f.origin).read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(saved.values.get(key), nextAccess);
  assert.equal(saved.values.get(refreshKey), nextRefresh);
  assert.equal(saved.values.get(pendingKey), "refreshing");
  assert.equal(f.family(), refresh);
  assert.equal(f.live(), access);
  assert.equal(f.calls.filter(call => call.method === "DELETE").length, 0);
});

test("merchant installed recovery cannot revoke a live verified session", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.signOut(signal(), null), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("merchant revoked access requires explicit installed recovery of the original known family", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, familyId })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  f.revokeAfter();
  await readMerchantDSHStanding(f.dsh, access, signal());
  assert.equal(f.live(), null);
  await assert.rejects(native.signOut(signal(), actor), { status: 401 });
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.family(), refresh);
  await native.signOut(signal(), null);
  assert.equal(f.family(), null);
  assert.equal(saved.values.size, 0);
});

test("Merchant installed retirement refuses another actor or role at Identity without clearing credentials", async t => {
  const f = await fixture(t);
  const nativeKey = key + ".refresh.v1";
  for (const [id, role] of [[other, "merchant"], [actor, "customer"]]) {
    f.familyContext(id, role);
    const saved = storage([[key, access], [nativeKey, refresh],
      [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
    const native = createMerchantNativeSession(saved, f.origin);
    await assert.rejects(native.signOut(signal(), actor), { code: "MERCHANT_CONTEXT_CHANGED" });
    assert.equal(saved.values.get(nativeKey), refresh);
    assert.equal(saved.values.get(key), access);
    assert.equal(f.family(), refresh);
    assert.equal(f.live(), access);
    assert.equal(f.calls.filter(c => c.method === "DELETE" && c.path === ids.getVerifiedIdentitySession.path).length, 0);
  }
});

test("Merchant refresh-only installed recovery refuses a mismatched owner family", async t => {
  const f = await fixture(t);
  f.familyContext(other, "merchant");
  const saved = storage([[key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, familyId })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  await assert.rejects(native.signOut(signal(), null), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
  assert.equal(f.family(), refresh);
});

test("Merchant renewal rejects a foreign refresh family before rotation in installed transport", async t => {
  const f = await fixture(t);
  f.short();
  for (const [id, role] of [[other, "merchant"], [actor, "customer"]]) {
    f.familyContext(id, role);
    const saved = storage([[key, access], [key + ".refresh.v1", refresh],
      [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
    const native = createMerchantNativeSession(saved, f.origin);
    await assert.rejects(native.read(signal()), { code: "SESSION_CONTEXT_CHANGED" });
    assert.equal(saved.values.get(key), access);
    assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
    assert.equal(saved.values.get(key + ".pending.v1"), "refreshing");
    assert.equal(f.family(), refresh);
    assert.equal(f.live(), access);
    assert.equal(f.calls.filter(c => c.method === "DELETE").length, 0);
  }
});

test("native authority settles the explicitly selected owner without requiring another service", async t => {
  const f = await fixture(t);
  const native = createMerchantNativeSession(storage(), f.origin);
  await native.verify(ticket, "123456", signal());
  const requests = [];
  const wallet = await listen(t, (req, res) => {
    requests.push(req.headers.authorization);
    res.writeHead(200, {"Content-Type":"application/json"}); res.end(JSON.stringify({amount:0}));
  });
  const calls = f.calls.length;
  await assert.rejects(native.withSession("dsh", signal(), null, () => assert.fail("missing owner dispatch"), actor), {code:"OWNER_UNAVAILABLE"});
  await assert.rejects(native.withSession("dsh", signal(), f.origin, () => assert.fail("Identity relay dispatch"), actor), {code:"OWNER_UNAVAILABLE"});
  assert.equal(f.calls.length,calls);
  const result = await native.withSession("wlt", signal(), wallet, async (bearer, origin) => {
    assert.equal(origin,wallet);
    return (await fetch(origin, {headers:{Authorization:"Bearer "+bearer}})).json();
  },actor);
  assert.deepEqual(result.value,{amount:0});
  assert.equal(requests.length,1);
  assert.equal(f.commerce.length,0);
});
test("Merchant native topology uses the canonical owner selectors and no financial DSH dependency", async () => {
  const {readFile} = await import("node:fs/promises");
  const source = file => readFile(new URL(file,import.meta.url),"utf8");
  const configuration = await source("./owner-configuration.ts");
  assert.match(configuration,/dshOrigin: isolatedNativeDshOrigin\(Platform\.OS, isDevice, identityOrigin,/);
  assert.match(configuration,/wltOrigin: isolatedNativeWltOrigin\(Platform\.OS, isDevice, identityOrigin,/);
  const admission = await source("./admission-transport.ts");
  assert.match(admission,/owner === "dsh" \? merchantOwnerConfiguration\.dshOrigin : merchantOwnerConfiguration\.wltOrigin/);
  for(const path of ["../finance/commercial-agreement-transport.ts"]){
    assert.match(await source(path),/withNativeMerchantSession\("wlt", signal,/);
  }
});

test("Merchant retirement cannot remove a successor installed between credential deletions", async t => {
  const f = await fixture(t);
  const refreshKey = key + ".refresh.v1", bindingKey = key + ".binding.v1", pendingKey = key + ".pending.v1";
  const saved = storage([[key, access], [refreshKey, refresh],
    [bindingKey, JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const successor = new Map([[key, Buffer.alloc(32, 91).toString("base64url")],
    [bindingKey, JSON.stringify({ origin: f.origin, actorId: "replacement-actor" })]]);
  const remove = saved.remove;
  saved.remove = async name => {
    await remove(name);
    if (name === refreshKey) for (const [field, value] of successor) saved.values.set(field, value);
  };
  await assert.rejects(createMerchantNativeSession(saved, f.origin).signOut(signal(), actor),
    { code: "OPERATION_RESULT_UNKNOWN" });
  for (const [name, value] of successor) assert.equal(saved.values.get(name), value);
  assert.equal(saved.values.get(pendingKey), "sign-out");
});

test("Merchant cancellation during durable quarantine prevents owner rotation", async t => {
  const f = await fixture(t);
  f.short();
  const refreshKey = key + ".refresh.v1", bindingKey = key + ".binding.v1", pendingKey = key + ".pending.v1";
  const saved = storage([[key, access], [refreshKey, refresh], [bindingKey, JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const controller = new AbortController();
  const put = saved.put;
  saved.put = async (name, value) => {
    await put(name, value);
    if (name === pendingKey && value === "refreshing") controller.abort();
  };
  await assert.rejects(createMerchantNativeSession(saved, f.origin).read(controller.signal));
  assert.equal(f.calls.filter(c => c.method === "POST" && c.path === ids.rotatePersistentIdentitySession.path).length, 0);
  assert.equal(saved.values.get(key), access);
  assert.equal(saved.values.get(refreshKey), refresh);
  assert.equal(saved.values.get(pendingKey), "refreshing");
});

test("Merchant native WLT admits the owner's explicit emulator port without DSH policy or guest dispatch", async () => {
  const identity = "http://10.0.2.2:3211";
  const wallet = "http://10.0.2.2:80";
  const native = createMerchantNativeSession(storage(), identity);
  assert.equal(isolatedNativeWltOrigin("android", false, identity, wallet, true), wallet);
  const unexpected = () => assert.fail("unadmitted owner dispatch");
  await assert.rejects(native.withSession("wlt", signal(), wallet, unexpected, actor), { code: "UNAUTHORIZED" });
  await assert.rejects(native.withSession("dsh", signal(), wallet, unexpected, actor), { code: "OWNER_UNAVAILABLE" });
  for (const origin of [identity, "http://localhost:3213", "http://10.0.2.2", "https://10.0.2.2:80", "http://10.0.2.2:080"]) {
    await assert.rejects(native.withSession("wlt", signal(), origin, unexpected, actor), { code: "OWNER_UNAVAILABLE" });
  }
});

test("native Store standing retains the shorter final Identity observation", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  const before = Date.now();
  const result = await native.withSession("dsh", signal(), f.dsh, async (bearer, origin) => {
    const value = await readMerchantDSHStanding(origin, bearer, signal());
    f.short();
    return value;
  }, actor);
  assert.deepEqual(result.value, { actorId: actor, stores: [] });
  assert.ok(result.expiresAt >= before + 60000 && result.expiresAt < before + 120000);
  assert.equal(Object.isFrozen(result), true);
});

test("expired Merchant presentation after acknowledged issuance preserves the installed credential generation", async t => {
  const start = Date.now();
  let wall = start;
  t.mock.method(Date, "now", () => wall);
  const f = await fixture(t);
  const saved = storage();
  const remove = saved.remove;
  saved.remove = async name => {
    await remove(name);
    if (name === key + ".pending.v1") wall = start + 601_000;
  };
  await assert.rejects(createMerchantNativeSession(saved, f.origin).verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(saved.values.get(key + ".pending.v1"), undefined);
  assert.equal(saved.values.get(key), access);
  assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
  assert.equal(f.live(), access);
  assert.equal(f.family(), refresh);
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer]);
});

test("Merchant initial handoff refuses a refresh grant expired during storage before release", async t => {
  let wall = Date.now(), mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const f = await fixture(t);
  f.grantSeconds(1);
  const saved = storage(), put = saved.put, remove = saved.remove;
  let released = false;
  saved.put = async (name, value) => {
    await put(name, value);
    if (name === key + ".refresh.v1") { mono += 1001; wall -= 10000; }
  };
  saved.remove = async name => {
    if (name === key + ".pending.v1" && saved.values.get(key)) released = true;
    await remove(name);
  };
  await assert.rejects(createMerchantNativeSession(saved, f.origin).verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(released, false);
  assert.equal(f.family(), null);
  assert.equal(saved.values.size, 0);
});


test("native DSH wire refusal retains the shorter settled Identity evidence, not local errors", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin);
  const before = Date.now();
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, async (bearer, origin) => {
    try { await readOrderPreparation(origin, bearer, "store-a", "order-" + "a".repeat(32), signal()); }
    catch (error) { f.short(); throw error; }
  }, actor), error => {
    assert.equal(error.code, "NOT_FOUND");
    assert.equal(error.status, 404);
    assert.ok(error.settledExpiresAt >= before + 60000 && error.settledExpiresAt < before + 120000);
    return true;
  });
  const local = new DshPublicError(404, "NOT_FOUND");
  await assert.rejects(native.withSession("dsh", signal(), f.dsh, async () => { throw local; }, actor), error => {
    assert.equal(error, local);
    assert.equal(error.settledExpiresAt, undefined);
    return true;
  });
});

test("Merchant issuance settles the actual owner after durable acknowledgement", async t => {
  for (const phase of ["refresh write", "marker release", "shortened receipt", "unavailable owner"]) {
    await t.test(phase, async st => {
      const f = await fixture(st);
      const saved = storage(), put = saved.put, remove = saved.remove;
      saved.put = async (name, value) => {
        await put(name, value);
        if (name === key + ".refresh.v1" && phase === "refresh write") f.retire();
      };
      saved.remove = async name => {
        await remove(name);
        if (name !== key + ".pending.v1") return;
        if (phase === "marker release") f.retire();
        if (phase === "shortened receipt") f.short();
        if (phase === "unavailable owner") f.outage(true);
      };
      const native = createMerchantNativeSession(saved, f.origin);
      if (phase === "shortened receipt") {
        const start = Date.now();
        const receipt = await native.verify(ticket, "123456", signal());
        assert.equal(receipt.actorId, actor);
        assert.ok(Date.parse(receipt.sessionExpiresAt) >= start + 60000 && Date.parse(receipt.sessionExpiresAt) < start + 120000);
      } else {
        await assert.rejects(native.verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
      }
      assert.equal(saved.values.get(key), access);
      assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
      assert.equal(saved.values.has(key + ".pending.v1"), false);
      assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer]);
      assert.equal(f.calls.filter(c => c.path === ids.verifyCustomerPhoneChallenge.path).length, 1);
      if (phase === "unavailable owner") {
        f.outage(false);
        assert.equal((await native.read(signal())).session.actorId, actor);
      }
    });
  }
});

test("Merchant issuance cannot publish or compensate a replaced final storage generation", async t => {
  const f = await fixture(t);
  const saved = storage(), get = saved.get;
  let replaced = false;
  saved.get = async name => {
    if (!replaced && name === key + ".pending.v1" && f.calls.filter(c => c.method === "GET" && c.path === ids.getVerifiedIdentitySession.path && c.bearer === access).length === 2) {
      saved.values.set(key, nextAccess);
      saved.values.set(key + ".refresh.v1", nextRefresh);
      replaced = true;
    }
    return get(name);
  };
  await assert.rejects(createMerchantNativeSession(saved, f.origin).verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(replaced, true);
  assert.equal(saved.values.get(key), nextAccess);
  assert.equal(saved.values.get(key + ".refresh.v1"), nextRefresh);
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer]);
  assert.equal(f.calls.filter(c => c.path === ids.verifyCustomerPhoneChallenge.path).length, 1);
});

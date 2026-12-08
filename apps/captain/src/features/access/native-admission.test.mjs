import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import * as dsh from "@bthwani/dsh";
import * as identity from "@bthwani/identity";
import { IdentityClientError } from "@bthwani/identity";
import { createNativeCaptainDispatchClient } from "../dispatch/dispatch-native-readers.ts";
import { createNativeCaptainWalletReaders } from "../wallet/wallet-native-readers.ts";
import { captureCaptainSession } from "./captain-session.ts";
import { createCaptainAdmission } from "./native-admission.ts";

const bearer = "fixture-captain";
const customer = "fixture-customer";
const refresh = "fixture-refresh";
const familyId = "01234567-89ab-4def-8123-456789abcdef";
const accessKey = "bthwani.captain.synthetic-admission.v1";
const refreshKey = accessKey + ".refresh.v1";
const pendingKey = accessKey + ".pending.v1";
const bindingKey = accessKey + ".binding.v1";
const session = { actorId: "fixture-actor", role: "captain", sessionExpiresAt: "2099-01-01T00:00:00Z" };
const persistentSession = { ...session, familyId };

function fixture(options = {}) {
  const stored = new Map(options.installed ? [[accessKey, bearer], [refreshKey, refresh]] : options.rotate ? [[accessKey, "previous-bearer"], [refreshKey, "previous-refresh"]] : []);
  const calls = [];
  const count = name => calls.filter(item => item === name).length;
  const issued = { accessToken: bearer, sessionExpiresAt: options.issuedExpiry ?? session.sessionExpiresAt };
  const dependencies = {
    identity: {
      async verifyCustomerPhoneChallenge() { calls.push("phone"); return { accessToken: customer, sessionExpiresAt: session.sessionExpiresAt }; },
      async readVerifiedIdentitySession(_origin, token) {
        if (token !== customer) options.beforeOwnerRead?.(stored);
        if (token !== customer && options.ownerError) throw options.ownerError;
        return token === customer ? { ...session, role: "customer" } : options.ownerSession?.() ?? { ...persistentSession, actorId: options.actor ?? session.actorId };
      },
      async admitCurrentCustomerAsCaptain() {
        calls.push("admit");
        if (options.admitError) throw options.admitError;
        return issued;
      },
      async resumeCurrentCustomerCaptainSession() {
        calls.push("resume");
        if (options.resumeError) throw options.resumeError;
        return issued;
      },
      async establishPersistentIdentitySession() { calls.push("enroll"); options.afterEnroll?.(); return { familyId, refreshToken: refresh, refreshExpiresAt: options.refreshExpiry ?? session.sessionExpiresAt }; },
      async revokeVerifiedIdentitySession(_origin, token, signal) {
        assert.ok(!signal.aborted);
        calls.push("revoke:" + token);
        if (token === customer) options.afterCustomerRevocation?.(stored);
      },
      async revokePersistentIdentitySession() { calls.push("revoke-refresh"); options.afterRefreshRevocation?.(stored); },
      async readPersistentIdentityRole(_origin, previous, _refresh, role, _signal, prepare, commit) {
        if (options.installed) return { session: { ...persistentSession }, bearer };
        assert.equal(options.rotate, true);
        assert.equal(role, "captain");
        await prepare({ actorId: session.actorId, role: "captain", familyId });
        calls.push("rotation-dispatched");
        assert.equal(await commit({ accessToken: bearer, refreshToken: refresh, familyId, actorId: session.actorId, role: "captain" }, previous, true), true);
        return { session: { ...persistentSession }, bearer };
      },
      async issueCustomerPhoneChallenge() { return "fixture-ticket"; },
    },
    dsh: {
      async readApprovedCaptainStanding() { return options.standing?.() ?? { status: "APPROVED" }; },
      async readCaptainApplication() { calls.push("read-application"); if (options.readApplication) return options.readApplication(); throw new Error("unexpected application read"); },
      async requestCaptainApplication() { calls.push("request-application"); if (options.requestApplication) return options.requestApplication(); throw new Error("unexpected application mutation"); },
    },
    secureStorage: {
      async get(key) { options.beforeStorageRead?.(key); return stored.get(key) ?? null; },
      async put(key, value) { stored.set(key, value); options.afterStoragePut?.(key, value); },
      async remove(key) {
        if (key === options.retainRemovalKey) return;
        if (key === pendingKey && options.markerDelete === "before") throw new Error("marker retained");
        stored.delete(key);
        options.afterStorageRemove?.(key, stored);
        if (key === pendingKey && options.markerDelete === "after") throw new Error("acknowledgement lost");
      },
    },
  };
  const api = createCaptainAdmission({
    platform: options.platform ?? "android",
    identityOrigin: options.identityOrigin ?? "http://127.0.0.1:3201",
    dshOrigin: options.dshOrigin ?? "http://127.0.0.1:3202",
    ...dependencies,
  });
  return {
    stored, count, api,
    verify: () => api.verifyCaptainCode("fixture-ticket", "123456", new AbortController().signal),
    read: () => api.readCaptainAdmission(new AbortController().signal),
    leave: (expectedActor, signal = new AbortController().signal) => api.leaveCaptainAdmission(signal, expectedActor),
  };
}

test("unknown role admission never authorizes destructive reentry or local credentials", async () => {
  const h = fixture({ admitError: new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN") });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("admit"), 1);
  assert.equal(h.count("resume"), 0);
  assert.equal(h.count("enroll"), 0);
  assert.equal(h.count("revoke:" + customer), 1);
  assert.equal(h.stored.size, 0);
});

test("only definitive 409 already-provisioned permits one role reentry", async () => {
  const h = fixture({ admitError: new IdentityClientError(409, "ALREADY_PROVISIONED") });
  assert.deepEqual(await h.verify(), { state: "approved", session });
  assert.equal(h.count("admit"), 1);
  assert.equal(h.count("resume"), 1);
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.deepEqual(JSON.parse(h.stored.get(bindingKey)), { origin: "http://127.0.0.1:3201", actorId: session.actorId, familyId });
  assert.equal(h.stored.has(pendingKey), false);
  assert.equal(h.count("revoke:" + customer), 1);
});

test("mismatched conflict status is not permission to revoke existing sessions", async () => {
  const h = fixture({ admitError: new IdentityClientError(400, "ALREADY_PROVISIONED") });
  await assert.rejects(h.verify());
  assert.equal(h.count("resume"), 0);
  assert.equal(h.stored.size, 0);
});

test("uncertain reentry never retries or enrolls a persistent credential", async () => {
  const h = fixture({ admitError: new IdentityClientError(409, "ALREADY_PROVISIONED"),
    resumeError: new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN") });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("resume"), 1);
  assert.equal(h.count("enroll"), 0);
  assert.equal(h.stored.size, 0);
});

test("pending marker retained after deletion failure cannot report successful admission", async () => {
  const h = fixture({ markerDelete: "before" });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.stored.get(pendingKey), "in-flight");
  assert.equal(h.stored.has(accessKey), false);
  assert.equal(h.stored.has(refreshKey), false);
  assert.equal(h.stored.has(bindingKey), false);
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.count("revoke:" + bearer), 1);
});

test("lost acknowledgement after marker deletion preserves confirmed credentials", async () => {
  const h = fixture({ markerDelete: "after" });
  assert.deepEqual(await h.verify(), { state: "approved", session });
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.equal(h.stored.has(pendingKey), false);
  assert.equal(h.count("revoke:" + bearer), 0);
});

test("cross-actor role issuance is rejected and revoked without enrolling", async () => {
  const h = fixture({ actor: "different-actor" });
  await assert.rejects(h.verify(), { code: "PHONE_CHALLENGE_CONSUMED" });
  assert.equal(h.count("enroll"), 0);
  assert.equal(h.count("revoke:" + bearer), 1);
  assert.equal(h.count("revoke:" + customer), 1);
  assert.equal(h.stored.size, 0);
});

test("rotation also refuses to expose credentials while quarantine release is unconfirmed", async () => {
  const h = fixture({ rotate: true, markerDelete: "before" });
  await assert.rejects(h.read(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.stored.get(pendingKey), "refreshing");
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
});

test("rotation survives lost release acknowledgement when durable marker is absent", async () => {
  const h = fixture({ rotate: true, markerDelete: "after" });
  const result = await h.read();
  assert.deepEqual(result.session, session);
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.equal(h.stored.has(pendingKey), false);
});

test("independent admission owners never share storage or requests", async () => {
  const first = fixture();
  const second = fixture();
  assert.deepEqual(await first.verify(), { state: "approved", session });
  assert.equal(second.stored.size, 0);
  assert.equal(second.count("phone"), 0);
  assert.equal(second.count("admit"), 0);
  assert.deepEqual(await second.verify(), { state: "approved", session });
  assert.equal(first.count("admit"), 1);
  assert.equal(second.count("admit"), 1);
});

test("unconfigured or web admission never dispatches an owner request", async () => {
  for (const options of [{ platform: "web" }, { identityOrigin: "" }, { dshOrigin: "" }]) {
    const h = fixture(options);
    await assert.rejects(h.verify(), { code: "OWNER_UNAVAILABLE" });
    assert.equal(h.count("phone"), 0);
    assert.equal(h.stored.size, 0);
  }
});

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return "http://127.0.0.1:" + server.address().port;
}

function reply(res, status, value) {
  res.writeHead(status, status === 204 ? { "Cache-Control": "no-store" } :
    { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(status === 204 ? undefined : JSON.stringify(value));
}

for (const admissionStatus of [201, 409, 503]) {
  test("actual SDK HTTP admission, handoff and rejection: " + admissionStatus, async t => {
    const customerToken = Buffer.alloc(32, 11).toString("base64url");
    const captainToken = Buffer.alloc(32, 12).toString("base64url");
    const refreshToken = Buffer.alloc(32, 13).toString("base64url");
    const ticket = "a".repeat(48);
    const actorId = "fixture-http-captain";
    const expiry = new Date(Date.now() + 600000).toISOString();
    const principal = role => ({ actorId, role, sessionExpiresAt: expiry });
    const issued = accessToken => ({ accessToken, sessionExpiresAt: expiry });
    const standing = { actorId, status: "APPROVED", version: 2 };
    const eventId = "captain-standing-2";
    let notificationRead = false;
    let enrolled = false;
    const calls = [];
    const unexpected = [];
    let phoneBody;
    const observe = (owner, req) => {
      const token = req.headers.authorization?.replace(/^Bearer /, "") ?? null;
      const key = req.method + " " + req.url;
      calls.push([owner, key, token]);
      return { token, key };
    };
    const identityOrigin = await listen(t, async (req, res) => {
      const { token, key } = observe("identity", req);
      if (key === "POST /v1/customer-auth/phone-verification" && token === null) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        phoneBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        return reply(res, 200, issued(customerToken));
      }
      if (key === "GET /v1/sessions/current") {
        if (token === customerToken) return reply(res, 200, principal("customer"));
        if (token === captainToken) return reply(res, 200, enrolled ? { ...principal("captain"), familyId } : principal("captain"));
      }
      if (key === "POST /v1/actors/me/captain-role" && token === customerToken) {
        return reply(res, admissionStatus, admissionStatus === 201 ? issued(captainToken) :
          { error: admissionStatus === 409 ? "ALREADY_PROVISIONED" : "OWNER_UNAVAILABLE" });
      }
      if (key === "POST /v1/actors/me/captain-session" && token === customerToken && admissionStatus === 409) {
        return reply(res, 200, issued(captainToken));
      }
      if (key === "POST /v1/sessions/persistent" && token === captainToken) {
        enrolled = true;
        return reply(res, 201, { familyId, refreshToken, refreshExpiresAt: expiry });
      }
      if (key === "DELETE /v1/sessions/current" && [customerToken, captainToken].includes(token)) return reply(res, 204);
      if (key === "DELETE /v1/sessions/refresh" && token === refreshToken) return reply(res, 204);
      unexpected.push(["identity", key]);
      return reply(res, 400, { error: "INVALID_REQUEST" });
    });
    const dshOrigin = await listen(t, (req, res) => {
      const { token, key } = observe("dsh", req);
      if ((key === "GET /v1/actors/me/captain-eligibility" && token === customerToken) ||
          (key === "GET /v1/captains/me/standing" && token === captainToken)) return reply(res, 200, standing);
      if (key === "GET /v1/actors/me/notifications" && token === captainToken) {
        return reply(res, 200, { actorId, unreadCount: notificationRead ? 0 : 1, items: [
          { id: eventId, kind: "CAPTAIN_STANDING_APPROVED", occurredAt: "2026-12-01T05:00:00.000000Z", read: notificationRead },
        ] });
      }
      if (key === "POST /v1/actors/me/notifications/" + eventId + "/read" && token === captainToken) {
        notificationRead = true;
        return reply(res, 200, { actorId, id: eventId, read: true });
      }
      unexpected.push(["dsh", key]);
      return reply(res, 403, { error: "FORBIDDEN" });
    });
    const stored = new Map();
    const api = createCaptainAdmission({
      platform: "android", identityOrigin, dshOrigin, identity, dsh,
      secureStorage: {
        async get(key) { return stored.get(key) ?? null; },
        async put(key, value) { stored.set(key, value); },
        async remove(key) { stored.delete(key); },
      },
    });
    const signal = AbortSignal.timeout(8000);
    const verify = () => api.verifyCaptainCode(ticket, "123456", signal);
    if (admissionStatus === 503) {
      await assert.rejects(verify(), { code: "OPERATION_RESULT_UNKNOWN" });
      assert.equal(stored.size, 0);
    } else {
      assert.deepEqual(await verify(), { state: "approved", session: principal("captain") });
      assert.equal(stored.get(accessKey), captainToken);
      assert.equal(stored.get(refreshKey), refreshToken);
      assert.equal(stored.has(pendingKey), false);
      assert.deepEqual(await api.readCaptainAdmission(signal), {
        enabled: true, standingReady: true, session: principal("captain"), standing,
      });
      const readInbox = () => api.withVerifiedCaptainOwner(signal, standing, principal("captain"), undefined, false,
        (origin, token, actor, lifetime) => dsh.listActorNotifications(origin, token, actor, undefined, lifetime));
      const mark = () => api.withVerifiedCaptainOwner(signal, standing, principal("captain"), undefined, true,
        (origin, token, actor, lifetime) => dsh.markActorNotificationRead(origin, token, actor, eventId, lifetime));
      assert.equal((await readInbox()).value.unreadCount, 1);
      assert.deepEqual((await mark()).value, { actorId, id: eventId, read: true });
      assert.equal((await readInbox()).value.unreadCount, 0);
      assert.deepEqual((await mark()).value, { actorId, id: eventId, read: true });
      assert.equal((await readInbox()).value.items[0].read, true);
      await assert.rejects(api.leaveCaptainAdmission(signal, "foreign-actor"), { code: "CAPTAIN_CONTEXT_CHANGED" });
      assert.equal(stored.get(accessKey), captainToken);
      stored.set(pendingKey, "refreshing");
      await assert.rejects(api.leaveCaptainAdmission(signal, "foreign-actor"), { code: "CAPTAIN_CONTEXT_CHANGED" });
      assert.equal(stored.get(refreshKey), refreshToken);
      assert.equal(stored.get(pendingKey), "refreshing");
      await api.leaveCaptainAdmission(signal, actorId);
      assert.equal(stored.size, 0);
    }
    assert.deepEqual(phoneBody, { ticket, code: "123456" });
    assert.deepEqual(unexpected, []);
    const count = (key, token) => calls.filter(call => call[1] === key && call[2] === token).length;
    assert.equal(count("POST /v1/actors/me/captain-role", customerToken), 1);
    assert.equal(count("POST /v1/actors/me/captain-session", customerToken), admissionStatus === 409 ? 1 : 0);
    assert.equal(count("POST /v1/sessions/persistent", captainToken), admissionStatus === 503 ? 0 : 1);
    assert.equal(count("DELETE /v1/sessions/current", customerToken), 1);
    assert.equal(count("DELETE /v1/sessions/current", captainToken), admissionStatus === 503 ? 0 : 1);
    assert.equal(count("DELETE /v1/sessions/refresh", refreshToken), admissionStatus === 503 ? 0 : 1);
  });
}

test("stale actor cannot recover or revoke a different actor pending credential handoff", async () => {
  const h = fixture({ rotate: true, actor: "another-captain" });
  h.stored.set(pendingKey, "refreshing");
  const before = [...h.stored];
  await assert.rejects(h.leave(session.actorId), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.deepEqual([...h.stored], before);
  assert.equal(h.count("revoke-refresh"), 0);
  assert.equal(h.count("revoke:previous-bearer"), 0);
});

test("context-bound signout refuses an unverified access credential or refresh-only state", async () => {
  for (const [refreshOnly, pending] of [[false, true], [true, true], [false, false], [true, false]]) {
    const h = fixture({ rotate: true, ownerError: new IdentityClientError(401, "UNAUTHORIZED") });
    if (refreshOnly) h.stored.delete(accessKey);
    if (pending) h.stored.set(pendingKey, "refreshing");
    const before = [...h.stored];
    await assert.rejects(h.leave(session.actorId), { code: "CAPTAIN_CONTEXT_CHANGED" });
    assert.deepEqual([...h.stored], before);
    assert.equal(h.count("revoke-refresh"), 0);
    assert.equal(h.count("revoke:previous-bearer"), 0);
  }
});

test("verified matching actor retains pending handoff cleanup", async () => {
  for (const expected of [session.actorId]) {
    const h = fixture({ rotate: true });
    h.stored.set(pendingKey, "refreshing");
    await h.leave(expected);
    assert.equal(h.stored.size, 0);
    assert.equal(h.count("revoke-refresh"), 1);
    assert.equal(h.count("revoke:previous-bearer"), 1);
  }
});

test("logout rejects a changed credential snapshot even after matching owner read", async () => {
  const h = fixture({ rotate: true, beforeOwnerRead: stored => stored.set(refreshKey, "changed-refresh") });
  await assert.rejects(h.leave(session.actorId), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(h.stored.get(refreshKey), "changed-refresh");
  assert.equal(h.stored.has(pendingKey), false);
  assert.equal(h.count("revoke-refresh"), 0);
  assert.equal(h.count("revoke:previous-bearer"), 0);
});

test("cancelled logout neither creates a marker nor revokes the credential snapshot", async () => {
  for (const duringRead of [false, true]) {
    const controller = new AbortController();
    const h = fixture({ rotate: true, beforeOwnerRead: () => controller.abort() });
    if (!duringRead) controller.abort();
    const before = [...h.stored];
    await assert.rejects(h.leave(session.actorId, controller.signal), { code: "OPERATION_RESULT_UNKNOWN" });
    assert.deepEqual([...h.stored], before);
    assert.equal(h.count("revoke-refresh"), 0);
    assert.equal(h.count("revoke:previous-bearer"), 0);
  }
});

test("unidentified logout cannot revoke a refresh-only credential; entry abandons it locally", async () => {
  const h = fixture({ rotate: true });
  h.stored.delete(accessKey);
  const before = [...h.stored];
  await assert.rejects(h.leave(), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.deepEqual([...h.stored], before);
  assert.equal(h.count("revoke-refresh"), 0);
  await h.read();
  assert.equal(h.stored.size, 0);
  assert.equal(h.count("revoke-refresh"), 0);
});

test("entry automatically retires an interrupted bound family without user action", async () => {
  for (const marker of [null, "refreshing", "sign-out", "owner-denied"]) {
    const h = fixture();
    h.stored.set(bindingKey, JSON.stringify({ origin: "http://127.0.0.1:3201", actorId: session.actorId, familyId }));
    h.stored.set(refreshKey, refresh);
    if (marker) h.stored.set(pendingKey, marker);
    assert.deepEqual(await h.read(), { enabled: true, standingReady: true, session: null });
    assert.equal(h.stored.size, 0);
    assert.equal(h.count("revoke-refresh"), 1);
  }
});

test("entry preserves a bound interrupted family when its owner refuses or is unavailable", async () => {
  for (const error of [new IdentityClientError(409, "SESSION_CONTEXT_CHANGED"), new IdentityClientError(503, "OWNER_UNAVAILABLE")]) {
    const h = fixture({ afterRefreshRevocation() { throw error; } });
    h.stored.set(bindingKey, JSON.stringify({ origin: "http://127.0.0.1:3201", actorId: session.actorId, familyId }));
    h.stored.set(refreshKey, refresh);
    h.stored.set(pendingKey, "refreshing");
    const before = [...h.stored];
    await assert.rejects(h.read(), { code: error.code });
    assert.deepEqual([...h.stored], before);
    assert.equal(h.count("revoke-refresh"), 1);
  }
});
test("unbound incomplete or quarantined generations are abandoned locally without remote revocation", async () => {
  for (const [access, savedRefresh, marker] of [
    [false, true, null], [true, true, "refreshing"], [false, false, "in-flight"], [false, true, "sign-out"],
  ]) {
    const h = fixture();
    if (access) h.stored.set(accessKey, bearer);
    if (savedRefresh) h.stored.set(refreshKey, refresh);
    if (marker) h.stored.set(pendingKey, marker);
    assert.deepEqual(await h.read(), { enabled: true, standingReady: true, session: null });
    assert.equal(h.stored.size, 0);
    assert.equal(h.count("revoke-refresh"), 0);
    assert.equal(h.count("revoke:" + bearer), 0);
    assert.equal(h.count("phone"), 0);
  }
});

test("a genuinely empty device is eligible for new admission", async () => {
  const h = fixture();
  assert.deepEqual(await h.read(), {
    enabled: true, standingReady: true, session: null,
  });
});

test("local unbound recovery does not require a DSH origin or send secrets", async () => {
  const h = fixture({ dshOrigin: "" });
  h.stored.set(refreshKey, refresh);
  assert.deepEqual(await h.read(), {
    enabled: true, standingReady: false, session: null,
  });
  assert.equal(h.stored.size, 0);
  assert.equal(h.count("revoke-refresh"), 0);
});

test("unconfigured admission cannot authorize recovery or a new login", async () => {
  for (const options of [{ platform: "web" }, { identityOrigin: "" }]) {
    const h = fixture(options);
    h.stored.set(refreshKey, refresh);
    assert.deepEqual(await h.read(), {
      enabled: false, standingReady: false, session: null,
    });
    await assert.rejects(h.leave(), { code: "OWNER_UNAVAILABLE" });
    assert.equal(h.stored.get(refreshKey), refresh);
    assert.equal(h.count("revoke-refresh"), 0);
  }
});

test("Captain owner operation binds the current actor and standing before and after dispatch", async () => {
  const standing = { actorId: session.actorId, status: "APPROVED", version: 2 };
  const h = fixture({ rotate: true, standing: () => standing });
  const signal = new AbortController().signal;
  const receipt = await h.api.withVerifiedCaptainOwner(signal, standing, { ...session }, undefined, false, async (origin, token, actor) => {
    assert.equal(origin, "http://127.0.0.1:3202");
    assert.equal(token, bearer);
    assert.equal(actor, session.actorId);
    return { actorId: actor };
  });
  assert.deepEqual(receipt.value, { actorId: session.actorId });
  assert.ok(receipt.expiresAt > Date.now());
});

test("Captain owner operation rejects changed recipient, standing, credentials and cancelled results", async () => {
  const standing = { actorId: session.actorId, status: "APPROVED", version: 2 };
  for (const change of ["actor", "version", "credential", "abort", "receipt"]) {
    let current = standing;
    const h = fixture({ rotate: true, standing: () => current });
    const controller = new AbortController();
    let dispatched = false;
    const expected = change === "actor" ? { ...standing, actorId: "foreign" } : standing;
    await assert.rejects(h.api.withVerifiedCaptainOwner(controller.signal, expected, { ...session }, undefined, false, async () => {
      dispatched = true;
      if (change === "version") current = { ...standing, version: 3 };
      if (change === "credential") h.stored.set(accessKey, "different");
      if (change === "abort") controller.abort();
      return { actorId: change === "receipt" ? "foreign" : session.actorId };
    }));
    assert.equal(dispatched, change !== "actor");
  }
});

test("Captain acknowledgement with uncertain result is never reported as confirmed", async () => {
  const standing = { actorId: session.actorId, status: "APPROVED", version: 2 };
  const h = fixture({ rotate: true, standing: () => standing });
  await assert.rejects(h.api.withVerifiedCaptainOwner(new AbortController().signal, standing, { ...session }, undefined, true, async () => {
    h.stored.set(pendingKey, "sign-out");
    return { actorId: session.actorId };
  }), { code: "OPERATION_RESULT_UNKNOWN" });
});

test("Captain admission revalidates Identity after the DSH standing receipt", async t => {
  for (const scenario of ["current", "revoked", "foreign", "unavailable"]) {
    await t.test(scenario, async child => {
      const token = Buffer.alloc(32, 21).toString("base64url");
      const grant = Buffer.alloc(32, 22).toString("base64url");
      const actorId = "fixture-revalidated-captain";
      const current = { actorId, role: "captain", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() };
      const standing = { actorId, status: "APPROVED", version: 2 };
      let afterStanding = false;
      const reads = [];
      const identityOrigin = await listen(child, (req, res) => {
        if (req.method !== "GET" || req.url !== "/v1/sessions/current" || req.headers.authorization !== "Bearer " + token) {
          return reply(res, 400, { error: "INVALID_REQUEST" });
        }
        reads.push(afterStanding);
        if (afterStanding && scenario === "revoked") {
          res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
          return reply(res, 401, { error: "UNAUTHORIZED" });
        }
        if (afterStanding && scenario === "unavailable") return reply(res, 503, { error: "OWNER_UNAVAILABLE" });
        return reply(res, 200, afterStanding && scenario === "foreign" ? { ...current, familyId, actorId: "foreign-captain" } : { ...current, familyId });
      });
      const dshOrigin = await listen(child, (req, res) => {
        if (req.method !== "GET" || req.url !== "/v1/captains/me/standing" || req.headers.authorization !== "Bearer " + token) {
          return reply(res, 400, { error: "INVALID_REQUEST" });
        }
        afterStanding = true;
        return reply(res, 200, standing);
      });
      const stored = new Map([[accessKey, token], [refreshKey, grant],
        [bindingKey, JSON.stringify({ origin: identityOrigin, actorId, familyId })]]);
      const before = [...stored];
      const api = createCaptainAdmission({
        platform: "android", identityOrigin, dshOrigin, identity, dsh,
        secureStorage: {
          async get(key) { return stored.get(key) ?? null; },
          async put(key, value) { stored.set(key, value); },
          async remove(key) { stored.delete(key); },
        },
      });
      const read = () => api.readCaptainAdmission(AbortSignal.timeout(8000));
      if (scenario === "current") {
        assert.deepEqual(await read(), {
          enabled: true, standingReady: true, session: current, standing,
        });
      } else {
        await assert.rejects(read, { code: scenario === "revoked" ? "UNAUTHORIZED" :
          scenario === "foreign" ? "OWNER_RESPONSE_STALE" : "OWNER_UNAVAILABLE" });
      }
      assert.deepEqual(reads, [false, true]);
      assert.deepEqual([...stored], before);
    });
  }
});

test("Captain owner receipt expires or cancels during asynchronous storage readback", async t => {
  const standing = { actorId: session.actorId, status: "APPROVED", version: 2 };
  for (const scenario of ["before-abort", "after-abort", "after-expiry", "mutation-abort", "mutation-expiry"]) {
    await t.test(scenario, async child => {
      let now = Date.parse("2026-12-03T00:00:00Z");
      child.mock.method(Date, "now", () => now);
      const controller = new AbortController();
      let dispatched = false;
      let arm = false;
      const latest = { ...persistentSession, sessionExpiresAt: new Date(now + 1000).toISOString() };
      const h = fixture({
        installed: true,
        standing: () => {
          if (scenario === "before-abort" && !dispatched) arm = true;
          return standing;
        },
        ownerSession: () => { arm = true; return latest; },
        beforeStorageRead: key => {
          if (!arm || key !== accessKey) return;
          arm = false;
          if (scenario.endsWith("expiry")) now += 1001;
          else controller.abort();
        },
      });
      h.stored.set(bindingKey, JSON.stringify({ origin: "http://127.0.0.1:3201", actorId: session.actorId, familyId }));
      const before = [...h.stored];
      const mutation = scenario.startsWith("mutation");
      await assert.rejects(h.api.withVerifiedCaptainOwner(controller.signal, standing, { ...session }, undefined, mutation, async () => {
        dispatched = true;
        return { actorId: session.actorId };
      }), { code: mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE" });
      assert.equal(dispatched, scenario !== "before-abort");
      assert.deepEqual([...h.stored], before);
    });
  }
});
// Exercise the original Identity SDK over a disposable HTTP owner fixture.
// A verified access token identifies only its actor, not a different refresh.
test("Captain bound logout narrows the refresh family and preserves unverified installed credentials", async t => {
  for (const scenario of ["foreign", "unknown", "matching", "explicit"]) {
    await t.test(scenario, async child => {
      const token = Buffer.alloc(32, 51).toString("base64url");
      const grant = Buffer.alloc(32, 52).toString("base64url");
      const actorId = "fixture-captain-bound";
      const current = { actorId, role: "captain", familyId, sessionExpiresAt: new Date(Date.now() + 600000).toISOString() };
      const calls = [];
      let foreignRetired = false;
      const identityOrigin = await listen(child, (req, res) => {
        const context = req.headers["x-session-context"] ?? null;
        calls.push([req.method, req.url, context]);
        if (req.method === "GET" && req.headers.authorization === "Bearer " + token) return reply(res, 200, current);
        if (req.method === "DELETE" && req.url === "/v1/sessions/refresh" && req.headers.authorization === "Bearer " + grant) {
          if (scenario === "unknown") {
            res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
            return reply(res, 401, { error: "UNAUTHORIZED" });
          }
          if (scenario === "foreign") {
            if (context === "captain:" + actorId + ":" + familyId) return reply(res, 409, { error: "SESSION_CONTEXT_CHANGED" });
            foreignRetired = true;
          }
          return reply(res, 204);
        }
        if (req.method === "DELETE" && req.url === "/v1/sessions/current" && req.headers.authorization === "Bearer " + token) {
          return reply(res, 204);
        }
        return reply(res, 400, { error: "INVALID_REQUEST" });
      });
      const stored = new Map([[accessKey, token], [refreshKey, grant]]);
      if (scenario === "unknown" || scenario === "matching") stored.set(pendingKey, "refreshing");
      const before = [...stored];
      const api = createCaptainAdmission({
        platform: "android", identityOrigin, dshOrigin: "", identity, dsh,
        secureStorage: {
          async get(key) { return stored.get(key) ?? null; },
          async put(key, value) { stored.set(key, value); },
          async remove(key) { stored.delete(key); },
        },
      });
      const leave = () => api.leaveCaptainAdmission(AbortSignal.timeout(8000), scenario === "explicit" ? undefined : actorId);
      if (scenario === "explicit") {
        await assert.rejects(leave, { code: "CAPTAIN_CONTEXT_CHANGED" });
        assert.deepEqual([...stored], before);
        assert.deepEqual(calls, []);
      } else if (scenario === "foreign" || scenario === "unknown") {
        await assert.rejects(leave, { code: "CAPTAIN_CONTEXT_CHANGED" });
        assert.deepEqual([...stored], before);
        assert.equal(foreignRetired, false);
        assert.deepEqual(calls, [["GET", "/v1/sessions/current", null],
          ["GET", "/v1/sessions/current", null],
          ["DELETE", "/v1/sessions/refresh", "captain:" + actorId + ":" + familyId]]);
      } else {
        await leave();
        assert.equal(stored.size, 0);
        assert.deepEqual(calls, [["GET", "/v1/sessions/current", null],
          ["GET", "/v1/sessions/current", null],
          ["DELETE", "/v1/sessions/refresh", "captain:" + actorId + ":" + familyId],
          ["DELETE", "/v1/sessions/current", null]]);
      }
    });
  }
});
test("retirement retains quarantine when secure storage does not acknowledge removal", async () => {
  const h = fixture({ installed: true, retainRemovalKey: refreshKey });
  await assert.rejects(h.leave(session.actorId), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(pendingKey), "sign-out");
});

test("retirement never deletes a replacement installed snapshot after a dispatched revocation", async () => {
  const h = fixture({ installed: true, afterRefreshRevocation: stored => stored.set(accessKey, "replacement-access") });
  await assert.rejects(h.leave(session.actorId), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.count("revoke:" + bearer), 0);
  assert.equal(h.stored.get(accessKey), "replacement-access");
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.equal(h.stored.get(pendingKey), "sign-out");
});

test("verified Captain admission persists actor expectation across restart and access expiry", async t => {
  const token = Buffer.alloc(32, 81).toString("base64url");
  const grant = Buffer.alloc(32, 82).toString("base64url");
  const next = Buffer.alloc(32, 83).toString("base64url");
  const nextGrant = Buffer.alloc(32, 84).toString("base64url");
  const third = Buffer.alloc(32, 85).toString("base64url");
  const thirdGrant = Buffer.alloc(32, 86).toString("base64url");
  const actorId = "fixture-captain-renewal";
  const verified = { actorId, role: "captain", familyId, sessionExpiresAt: new Date(Date.now() + 600000).toISOString() };
  const standing = { actorId, status: "APPROVED", version: 1 };
  let active = token, activeGrant = grant;
  let expired = false;
  let rotations = 0;
  const origin = await listen(t, (req, res) => {
    if (req.method === "GET" && req.url === "/v1/sessions/current") {
      if (req.headers.authorization === "Bearer " + active && !expired) return reply(res, 200, verified);
      res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
      return reply(res, 401, { error: "UNAUTHORIZED" });
    }
    if (req.method === "POST" && req.url === "/v1/sessions/refresh") {
      rotations++;
      if (req.headers.authorization !== "Bearer " + activeGrant || req.headers["x-session-context"] !== "captain:" + actorId + ":" + familyId) {
        return reply(res, 409, { error: "SESSION_CONTEXT_CHANGED" });
      }
      active = rotations === 1 ? next : third;
      activeGrant = rotations === 1 ? nextGrant : thirdGrant;
      expired = false;
      return reply(res, 200, { familyId, accessToken: active, refreshToken: activeGrant, sessionExpiresAt: verified.sessionExpiresAt,
        refreshExpiresAt: new Date(Date.now() + 86400000).toISOString() });
    }
    if (req.method === "GET" && req.url === "/v1/captains/me/standing" &&
        req.headers.authorization === "Bearer " + active) return reply(res, 200, standing);
    return reply(res, 400, { error: "INVALID_REQUEST" });
  });
  const stored = new Map([[accessKey, token], [refreshKey, grant]]);
  const secureStorage = {
    async get(key) { return stored.get(key) ?? null; },
    async put(key, value) { stored.set(key, value); },
    async remove(key) { stored.delete(key); },
  };
  const make = () => createCaptainAdmission({ platform: "android", identityOrigin: origin, dshOrigin: origin, identity, dsh, secureStorage });
  // An unbound legacy pair performs one owner-verified rotation to establish family binding.
  assert.equal((await make().readCaptainAdmission(AbortSignal.timeout(5000))).session?.actorId, actorId);
  assert.equal(rotations, 1);
  expired = true;
  const renewed = await make().readCaptainAdmission(AbortSignal.timeout(5000));
  assert.deepEqual(renewed.standing, standing);
  assert.equal(renewed.session?.actorId, actorId);
  assert.equal(rotations, 2);
  assert.equal(stored.get(accessKey), third);
  assert.equal(stored.get(refreshKey), thirdGrant);
  assert.equal(stored.has(pendingKey), false);
  assert.deepEqual(JSON.parse(stored.get(bindingKey)), { origin, actorId, familyId });

  // An expired legacy pair cannot acquire an actor from the refresh receipt.
  expired = true;
  stored.clear();
  stored.set(accessKey, token);
  stored.set(refreshKey, grant);
  const legacy = await make().readCaptainAdmission(AbortSignal.timeout(5000));
  assert.equal(legacy.session, null);
  assert.equal(legacy.standing, undefined);
  assert.equal(rotations, 2);
  assert.equal(stored.size, 0);

  // A different retained principal is refused by the owner before rotation.
  stored.set(accessKey, third);
  stored.set(refreshKey, thirdGrant);
  stored.set(bindingKey, JSON.stringify({ origin, actorId: "another-captain", familyId }));
  await assert.rejects(make().readCaptainAdmission(AbortSignal.timeout(5000)), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(rotations, 3);
  assert.equal(stored.get(accessKey), third);
  assert.equal(stored.get(refreshKey), thirdGrant);
  assert.equal(stored.get(pendingKey), "refreshing");

  // Credentials from another owner are not sent to this one.
  stored.delete(pendingKey);
  stored.set(bindingKey, JSON.stringify({ origin: "http://127.0.0.1:1", actorId }));
  await assert.rejects(make().readCaptainAdmission(AbortSignal.timeout(5000)), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(rotations, 3);
  assert.equal(stored.get(accessKey), third);
  assert.equal(stored.get(refreshKey), thirdGrant);
});

test("Captain settlement rejects a replaced refresh credential even with the same actor and access bearer", async () => {
  const standing = { actorId: session.actorId, status: "APPROVED", version: 2 };
  for (const phase of ["entry", "before-dispatch", "after-read", "after-write"]) {
    let h;
    let dispatched = false;
    h = fixture({
      installed: true,
      standing: () => {
        if (phase === "entry" || phase === "before-dispatch") h.stored.set(refreshKey, "replacement-refresh");
        return standing;
      },
    });
    h.stored.set(bindingKey, JSON.stringify({ origin: "http://127.0.0.1:3201", actorId: session.actorId }));
    const action = async () => {
      dispatched = true;
      h.stored.set(refreshKey, "replacement-refresh");
      return { actorId: session.actorId };
    };
    const run = phase === "entry" ? h.read : () => h.api.withVerifiedCaptainOwner(
      new AbortController().signal, standing, { ...session }, undefined, phase === "after-write", action);
    await assert.rejects(run, { code: phase === "after-write" ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE" }, phase);
    assert.equal(dispatched, phase === "after-read" || phase === "after-write", phase);
    assert.equal(h.stored.get(accessKey), bearer);
    assert.equal(h.stored.get(refreshKey), "replacement-refresh");
    assert.equal(h.stored.has(pendingKey), false);
    assert.equal(h.count("revoke-refresh"), 0);
  }
});

test("Captain retirement cannot remove a successor installed between credential deletions", async () => {
  const successor = new Map([[accessKey, "replacement-access"],
    [bindingKey, JSON.stringify({ origin: "http://127.0.0.1:3201", actorId: "replacement-actor" })]]);
  const h = fixture({ installed: true, afterStorageRemove(key, stored) {
    if (key === refreshKey) for (const [name, value] of successor) stored.set(name, value);
  } });
  await assert.rejects(h.leave(session.actorId), { code: "OPERATION_RESULT_UNKNOWN" });
  for (const [key, value] of successor) assert.equal(h.stored.get(key), value);
  assert.equal(h.stored.get(pendingKey), "sign-out");
});

test("Captain cancellation during durable quarantine prevents owner rotation", async () => {
  const controller = new AbortController();
  const h = fixture({ rotate: true, afterStoragePut(key, value) {
    if (key === pendingKey && value === "refreshing") controller.abort();
  } });
  await assert.rejects(h.api.readCaptainAdmission(controller.signal), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(h.count("rotation-dispatched"), 0);
  assert.equal(h.stored.get(accessKey), "previous-bearer");
  assert.equal(h.stored.get(refreshKey), "previous-refresh");
  assert.equal(h.stored.get(pendingKey), "refreshing");
});

test("native Captain private operations reject stale or foreign initiating evidence before credential admission", async t => {
  const expected = { actorId: session.actorId, status: "APPROVED", version: 2 };
  let storageReads = 0, dispatched = 0;
  const h = fixture({ installed: true, standing: () => expected, beforeStorageRead() { storageReads++; } });
  const wltOrigin = "http://127.0.0.1:3213";
  const cursor = Buffer.from("2026-12-03T00:00:00Z|funding-0001").toString("base64url");
  const fetch = t.mock.method(globalThis, "fetch", () => { assert.fail("invalid evidence reached WLT"); });
  const action = async () => { dispatched++; return { actorId: session.actorId }; };
  for (const [initiating, family] of [
    [session, "12345678-1234-4234-8234-123456789abc"],
    [{ ...session, actorId: "foreign" }, undefined],
    [{ ...session, role: "customer" }, undefined],
    [{ ...session, sessionExpiresAt: new Date(Date.now() - 1).toISOString() }, undefined],
    [{ ...session, sessionExpiresAt: "invalid" }, undefined],
  ]) {
    for (const mutation of [false, true]) {
      await assert.rejects(h.api.withVerifiedCaptainOwner(AbortSignal.timeout(1000), expected, initiating, family, mutation, action),
        { code: "CAPTAIN_CONTEXT_CHANGED" });
    }
    const readers = createNativeCaptainWalletReaders(initiating, family, wltOrigin, h.api.withVerifiedCaptainOwner);
    await assert.rejects(readers.read(expected, AbortSignal.timeout(1000)), { code: "CAPTAIN_CONTEXT_CHANGED" });
    await assert.rejects(readers.page(expected, cursor, AbortSignal.timeout(1000)), { code: "CAPTAIN_CONTEXT_CHANGED" });
  }
  assert.equal(storageReads, 0);
  assert.equal(dispatched, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("native Captain owner cannot extend the initiating receipt or regain its authority after clock rollback", async t => {
  const epoch = Date.parse("2026-12-03T00:00:00Z");
  let wall = epoch, mono = 100, storageReads = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const expected = { actorId: session.actorId, status: "APPROVED", version: 2 };
  const h = fixture({ installed: true, standing: () => expected, beforeStorageRead() { storageReads++; } });
  const initiating = { ...session, sessionExpiresAt: new Date(epoch + 500).toISOString() };
  const wltOrigin = "http://127.0.0.1:3213";
  const cursor = Buffer.from("2026-12-03T00:00:00Z|funding-0001").toString("base64url");
  const signal = AbortSignal.timeout(1000);
  const action = async () => ({ actorId: session.actorId });
  h.stored.set(bindingKey, JSON.stringify({ origin: "http://127.0.0.1:3201", actorId: session.actorId }));
  const readers = createNativeCaptainWalletReaders(initiating, undefined, wltOrigin, h.api.withVerifiedCaptainOwner);
  assert.equal((await h.api.withVerifiedCaptainOwner(signal, expected, initiating, undefined, false, action)).expiresAt, epoch + 500);
  const before = storageReads;
  mono += 1000;
  wall = epoch - 10000;
  const fetch = t.mock.method(globalThis, "fetch", () => { assert.fail("expired evidence reached WLT"); });
  await assert.rejects(h.api.withVerifiedCaptainOwner(signal, expected, initiating, undefined, true, action), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(readers.read(expected, signal), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(readers.page(expected, cursor, signal), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(storageReads, before);
  assert.equal(fetch.mock.callCount(), 0);
});

test("native Captain initial receipt expiring across standing and command settlement cannot authorize or confirm a write", async t => {
  const epoch = Date.parse("2026-12-03T00:00:00Z");
  for (const phase of ["before-dispatch", "after-read", "after-write"]) {
    await t.test(phase, async child => {
      let wall = epoch, mono = 100, dispatched = 0;
      child.mock.method(Date, "now", () => wall);
      child.mock.method(performance, "now", () => mono);
      const expected = { actorId: session.actorId, status: "APPROVED", version: 2 };
      const initiating = { ...session, sessionExpiresAt: new Date(epoch + 500).toISOString() };
      const expire = () => { mono += 1000; wall = epoch - 10000; };
      const h = fixture({ installed: true, standing: () => {
        if (phase === "before-dispatch") expire();
        return expected;
      } });
      h.stored.set(bindingKey, JSON.stringify({ origin: "http://127.0.0.1:3201", actorId: session.actorId, familyId }));
      const before = [...h.stored];
      await assert.rejects(h.api.withVerifiedCaptainOwner(AbortSignal.timeout(1000), expected, initiating, undefined,
        phase === "after-write", async () => {
          dispatched++;
          expire();
          return { actorId: session.actorId };
        }), { code: phase === "after-write" ? "OPERATION_RESULT_UNKNOWN" : "CAPTAIN_CONTEXT_CHANGED" });
      assert.equal(dispatched, phase === "before-dispatch" ? 0 : 1);
      assert.deepEqual([...h.stored], before);
    });
  }
});

test("native owner reinitialization cannot regain a retired presentation receipt", async t => {
  const epoch = Date.parse("2026-12-03T00:00:00Z");
  let wall = epoch, mono = 100, storageReads = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const initiating = captureCaptainSession({ ...session, sessionExpiresAt: new Date(epoch + 500).toISOString() });
  assert.ok(initiating);
  mono += 1000;
  wall -= 10000;
  const expected = { actorId: session.actorId, status: "APPROVED", version: 2 };
  const h = fixture({ installed: true, standing: () => expected, beforeStorageRead() { storageReads++; } });
  const wltOrigin = "http://127.0.0.1:3213";
  const cursor = Buffer.from("2026-12-03T00:00:00Z|funding-0001").toString("base64url");
  const signal = AbortSignal.timeout(1000);
  const action = async () => assert.fail("expired evidence dispatched a private operation");
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("expired evidence reached WLT"));
  const readers = createNativeCaptainWalletReaders(initiating.session, undefined, wltOrigin, h.api.withVerifiedCaptainOwner);
  for (const mutation of [false, true]) {
    await assert.rejects(h.api.withVerifiedCaptainOwner(signal, expected, initiating.session, undefined, mutation, action),
      { code: "CAPTAIN_CONTEXT_CHANGED" });
  }
  await assert.rejects(readers.read(expected, signal), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(readers.page(expected, cursor, signal), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(storageReads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("native DSH denial retains only verified actor-bound explicit recovery", async () => {
  for (const code of ["CAPTAIN_NOT_ELIGIBLE", "FORBIDDEN"]) {
    const h = fixture({ installed: true, standing() { throw new dsh.CaptainStandingError(403, code); } });
    const observed = await h.read();
    assert.deepEqual(observed, { enabled: true, standingReady: true, session });
    assert.equal(h.count("revoke-refresh"), 0);
    assert.equal(h.stored.get(accessKey), bearer);
    await assert.rejects(h.verify(), { code: "SIGN_OUT_REQUIRED" });
    await h.leave(observed.session.actorId);
    assert.equal(h.count("revoke-refresh"), 1);
    assert.equal(h.stored.size, 0);
  }
});

test("native DSH refusal cannot publish recovery for a replacement or unverified identity", async () => {
  for (const status of [401, 502, 503]) {
    const h = fixture({ installed: true, standing() { throw new dsh.CaptainStandingError(status, "CAPTAIN_NOT_ELIGIBLE"); } });
    await assert.rejects(h.read(), { status });
    assert.equal(h.count("revoke-refresh"), 0);
  }
  const h = fixture({ installed: true, actor: "foreign", standing() { throw new dsh.CaptainStandingError(403, "CAPTAIN_NOT_ELIGIBLE"); } });
  await assert.rejects(h.read(), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(h.count("revoke-refresh"), 0);
});

test("native admission refuses a browser family before any storage read or revocation", async () => {
  let reads = 0;
  const h = fixture({ installed: true, beforeStorageRead() { reads++; } });
  const familyId = "12345678-1234-4234-8234-123456789abc";
  await assert.rejects(h.api.readCaptainAdmission(AbortSignal.timeout(1000), { actorId: session.actorId, familyId }), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(h.api.leaveCaptainAdmission(AbortSignal.timeout(1000), session.actorId, familyId), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(reads, 0);
  assert.equal(h.count("revoke-refresh"), 0);
  assert.equal(h.stored.get(accessKey), bearer);
});

test("only definitive DSH eligibility refusal admits a Captain application command", async () => {
  for (const status of [400, 401, 502, 503]) {
    const h = fixture({ standing() { throw new dsh.CaptainStandingError(status, "CAPTAIN_NOT_ELIGIBLE"); },
      requestApplication: () => "PENDING" });
    await assert.rejects(h.verify());
    assert.equal(h.count("request-application"), 0);
    assert.equal(h.count("admit"), 0);
    assert.equal(h.stored.size, 0);
  }
  const h = fixture({ standing() { throw new dsh.CaptainStandingError(403, "CAPTAIN_NOT_ELIGIBLE"); },
    requestApplication: () => "PENDING" });
  assert.deepEqual(await h.verify(), { state: "pending" });
  assert.equal(h.count("request-application"), 1);
  assert.equal(h.count("admit"), 0);
});

test("unknown application outcome reconciles once and cannot turn malformed refusal into definitive rejection", async () => {
  for (const status of [403, 502]) {
    const h = fixture({ standing() { throw new dsh.CaptainStandingError(403, "CAPTAIN_NOT_ELIGIBLE"); },
      requestApplication() { throw new dsh.CaptainStandingError(0, "OPERATION_RESULT_UNKNOWN"); },
      readApplication() { throw new dsh.CaptainStandingError(status, "CAPTAIN_NOT_ELIGIBLE"); } });
    await assert.rejects(h.verify(), { code: status === 403 ? "CAPTAIN_NOT_ELIGIBLE" : "OPERATION_RESULT_UNKNOWN" });
    assert.equal(h.count("request-application"), 1);
    assert.equal(h.count("read-application"), 1);
    assert.equal(h.count("admit"), 0);
    assert.equal(h.stored.size, 0);
  }
});

test("missing DSH configuration preserves verified actor-bound recovery instead of treating a complete session as unidentified", async () => {
  const h = fixture({ installed: true, dshOrigin: "", standing() { assert.fail("unconfigured DSH must never be contacted"); } });
  const observed = await h.read();
  assert.deepEqual(observed, { enabled: true, standingReady: false, session });
  assert.equal(h.count("revoke-refresh"), 0);
  await assert.rejects(h.leave("replacement-actor"), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(h.stored.get(accessKey), bearer);
  await h.leave(observed.session.actorId);
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.stored.size, 0);
});

test("missing DSH configuration does not promote stale Identity evidence to an actor-bound recovery", async () => {
  const h = fixture({ installed: true, dshOrigin: "", actor: "foreign" });
  await assert.rejects(h.read(), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(h.count("revoke-refresh"), 0);
  assert.equal(h.stored.get(accessKey), bearer);
});

test("initial Captain handoff refuses owner context replacement after persistent enrollment", async () => {
  let enrolled = false;
  const h = fixture({
    afterEnroll() { enrolled = true; },
    ownerSession: () => enrolled ? { ...session, actorId: "foreign" } : { ...session },
  });
  await assert.rejects(h.verify(), { code: "PHONE_CHALLENGE_CONSUMED" });
  assert.equal(h.count("enroll"), 1);
  assert.equal(h.count("revoke-refresh"), 0);
  assert.equal(h.count("revoke:" + bearer), 0);
  assert.equal(h.stored.get(pendingKey), "in-flight");
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
  await assert.rejects(h.read(), { code: "CAPTAIN_CONTEXT_CHANGED" });
});

test("initial Captain handoff cannot release persistent credentials after its original receipt expires", async t => {
  let wall = Date.parse("2026-12-06T00:00:00Z");
  t.mock.method(Date, "now", () => wall);
  const original = { ...persistentSession, sessionExpiresAt: new Date(wall + 500).toISOString() };
  const h = fixture({
    ownerSession: () => original,
    afterStoragePut(key) { if (key === bindingKey) wall += 1000; },
  });
  await assert.rejects(h.verify());
  assert.equal(h.count("enroll"), 1);
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.stored.size, 0);
});

test("initial Captain handoff rejects withdrawn DSH standing before releasing the issued generation", async () => {
  let enrolled = false;
  const h = fixture({
    afterEnroll() { enrolled = true; },
    standing() {
      if (enrolled) throw new dsh.CaptainStandingError(403, "FORBIDDEN");
      return { status: "APPROVED" };
    },
  });
  await assert.rejects(h.verify(), { code: "PHONE_CHALLENGE_CONSUMED" });
  assert.equal(h.count("enroll"), 1);
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.stored.size, 0);
});

test("initial Captain handoff returns only the shorter confirmed Identity lifetime", async () => {
  let enrolled = false;
  const shorter = { ...session, sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const h = fixture({ afterEnroll() { enrolled = true; }, ownerSession: () => enrolled ? { ...shorter, familyId } : { ...session } });
  assert.deepEqual(await h.verify(), { state: "approved", session: shorter });
  assert.equal(h.stored.get(pendingKey), undefined);
  assert.equal(h.count("enroll"), 1);
});

test("initial Captain handoff preserves the shorter issued lifetime even when both verification receipts are longer", async () => {
  const issuedExpiry = new Date(Date.now() + 60_000).toISOString();
  const h = fixture({ issuedExpiry });
  assert.deepEqual(await h.verify(), { state: "approved", session: { ...session, sessionExpiresAt: issuedExpiry } });
  assert.equal(h.stored.get(pendingKey), undefined);
  assert.equal(h.count("enroll"), 1);
});

test("Captain initial handoff refuses a refresh grant expired before release", async t => {
  let wall = Date.now(), mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const h = fixture({
    refreshExpiry: new Date(wall + 500).toISOString(),
    afterStoragePut(name) { if (name === bindingKey) { mono += 501; wall -= 10000; } },
  });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.stored.size, 0);
});

test("Captain never presents an acknowledged family after temporary Customer cleanup invalidates its receipt", async t => {
  for (const scenario of ["abort", "session-expiry", "refresh-expiry", "replacement"]) {
    await t.test(scenario, async t => {
      const start = Date.now();
      let wall = start;
      t.mock.method(Date, "now", () => wall);
      const controller = new AbortController();
      const h = fixture({
        issuedExpiry: scenario === "session-expiry" ? new Date(start + 500).toISOString() : undefined,
        refreshExpiry: scenario === "refresh-expiry" ? new Date(start + 500).toISOString() : undefined,
        afterCustomerRevocation(stored) {
          if (scenario === "abort") controller.abort();
          else if (scenario === "replacement") stored.set(refreshKey, "replacement-refresh");
          else wall = start + 1000;
        },
      });
      await assert.rejects(h.api.verifyCaptainCode("fixture-ticket", "123456", controller.signal),
        { code: "OPERATION_RESULT_UNKNOWN" });
      assert.equal(h.count("phone"), 1);
      assert.equal(h.count("revoke:" + customer), 1);
      assert.equal(h.count("revoke:" + bearer), 0);
      assert.equal(h.count("revoke-refresh"), 0);
      assert.equal(h.stored.get(accessKey), bearer);
      assert.equal(h.stored.get(refreshKey), scenario === "replacement" ? "replacement-refresh" : refresh);
      assert.equal(h.stored.has(pendingKey), false);
    });
  }
});

test("temporary Customer cleanup cannot deliver a pending application or definitive refusal into a cancelled visit", async t => {
  for (const kind of ["pending", "refusal"]) {
    await t.test(kind, async () => {
      const controller = new AbortController();
      const h = fixture({
        standing() { throw new dsh.CaptainStandingError(403, "CAPTAIN_NOT_ELIGIBLE"); },
        requestApplication() {
          if (kind === "pending") return "PENDING";
          throw new dsh.CaptainStandingError(403, "CAPTAIN_NOT_ELIGIBLE");
        },
        afterCustomerRevocation() { controller.abort(); },
      });
      await assert.rejects(h.api.verifyCaptainCode("fixture-ticket", "123456", controller.signal),
        { code: "OPERATION_RESULT_UNKNOWN" });
      assert.equal(h.count("phone"), 1);
      assert.equal(h.count("request-application"), 1);
      assert.equal(h.count("revoke:" + customer), 1);
      assert.equal(h.count("admit"), 0);
      assert.equal(h.stored.size, 0);
    });
  }
});

test("Captain expired presentation after acknowledged release does not revoke the installed family", async t => {
  const start = Date.now();
  let wall = start;
  t.mock.method(Date, "now", () => wall);
  const h = fixture({
    issuedExpiry: new Date(start + 500).toISOString(),
    afterStorageRemove(name) { if (name === pendingKey) wall = start + 1000; },
  });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("revoke-refresh"), 0);
  assert.equal(h.count("revoke:" + bearer), 0);
  assert.equal(h.stored.get(pendingKey), undefined);
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
});

test("Captain final admission settles both owners after temporary Customer retirement", async t => {
  for (const scenario of ["identity-denied", "identity-unavailable", "standing-denied", "shorter-lifetime"]) {
    await t.test(scenario, async () => {
      let retired = false;
      const shorter = new Date(Date.now() + 60_000).toISOString();
      const h = fixture({
        afterCustomerRevocation() { retired = true; },
        ownerSession() {
          if (retired && scenario === "identity-denied") throw new IdentityClientError(401, "UNAUTHORIZED");
          if (retired && scenario === "identity-unavailable") throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
          return retired && scenario === "shorter-lifetime" ? { ...persistentSession, sessionExpiresAt: shorter } : { ...persistentSession };
        },
        standing() {
          if (retired && scenario === "standing-denied") throw new dsh.CaptainStandingError(403, "CAPTAIN_NOT_ELIGIBLE");
          return { status: "APPROVED" };
        },
      });
      if (scenario === "shorter-lifetime") {
        assert.deepEqual(await h.verify(), { state: "approved", session: { ...session, sessionExpiresAt: shorter } });
      } else {
        await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
      }
      assert.equal(h.count("phone"), 1);
      assert.equal(h.count("enroll"), 1);
      assert.equal(h.count("revoke:" + customer), 1);
      assert.equal(h.count("revoke:" + bearer), 0);
      assert.equal(h.count("revoke-refresh"), 0);
      assert.equal(h.stored.get(accessKey), bearer);
      assert.equal(h.stored.get(refreshKey), refresh);
      assert.equal(h.stored.has(pendingKey), false);
    });
  }
});

test("native dispatch refusal is settled only by actual DSH wire and current Captain standing and Identity", async t => {
  const token = Buffer.alloc(32, 51).toString("base64url");
  const refreshToken = Buffer.alloc(32, 52).toString("base64url");
  const actorId = "fixture-dispatch-captain";
  const principal = { actorId, role: "captain", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() };
  const standing = { actorId, status: "APPROVED", version: 2 };
  let scenario = "conflict", dispatched = false, mutations = 0;
  const identityOrigin = await listen(t, (req, res) => {
    if (req.method !== "GET" || req.url !== "/v1/sessions/current" || req.headers.authorization !== "Bearer " + token) {
      return reply(res, 400, { error: "INVALID_REQUEST" });
    }
    if (dispatched && scenario === "identity") {
      res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
      return reply(res, 401, { error: "UNAUTHORIZED" });
    }
    return reply(res, 200, { ...principal, familyId });
  });
  const dshOrigin = await listen(t, (req, res) => {
    if (req.headers.authorization !== "Bearer " + token) return reply(res, 403, { error: "FORBIDDEN" });
    if (req.method === "GET" && req.url === "/v1/captains/me/standing") {
      return reply(res, 200, dispatched && scenario === "standing" ? { ...standing, version: 3 } : standing);
    }
    if (req.method !== "POST" || !/^\/v1\/captains\/me\/dispatch-offers\/offer-test\/(accept|decline)$/.test(req.url)) {
      return reply(res, 400, { error: "INVALID_REQUEST" });
    }
    mutations++;
    dispatched = true;
    if (scenario === "unavailable") return reply(res, 503, { error: "OWNER_UNAVAILABLE" });
    return reply(res, 409, { error: "DISPATCH_CONFLICT" });
  });
  const stored = new Map([[accessKey, token], [refreshKey, refreshToken],
    [bindingKey, JSON.stringify({ origin: identityOrigin, actorId, familyId })]]);
  const api = createCaptainAdmission({
    platform: "android", identityOrigin, dshOrigin, identity, dsh,
    secureStorage: { async get(key) { return stored.get(key) ?? null; }, async put(key, value) { stored.set(key, value); }, async remove(key) { stored.delete(key); } },
  });
  const client = createNativeCaptainDispatchClient(principal, undefined, api.withVerifiedCaptainOwner);
  const signal = () => AbortSignal.timeout(8000);
  const accept = () => client.acceptOffer(standing, "offer-test", "assign-test", "operation-test", signal());
  const decline = () => client.declineOffer(standing, "offer-test", "operation-test", signal());
  const settled = error => {
    assert.equal(error.code, "DISPATCH_CONFLICT");
    assert.ok(error.settledExpiresAt > Date.now());
    assert.ok(error.settledExpiresAt <= Date.parse(principal.sessionExpiresAt));
    assert.ok(dsh.settleDshOwnerRefusal(error, error.settledExpiresAt));
    return true;
  };
  await assert.rejects(accept(), settled);
  dispatched = false;
  await assert.rejects(decline(), settled);
  for (const change of ["standing", "identity", "unavailable"]) {
    dispatched = false;
    scenario = change;
    await assert.rejects(accept(), { code: "OPERATION_RESULT_UNKNOWN" });
  }
  dispatched = false;
  scenario = "conflict";
  await assert.rejects(api.withVerifiedCaptainOwner(signal(), standing, principal, undefined, true, async () => {
    throw new dsh.DshPublicError(409, "DISPATCH_CONFLICT");
  }), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(mutations, 5);
});

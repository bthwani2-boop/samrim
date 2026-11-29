import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { CaptainStandingError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";

const fixtureKey = Symbol.for("bthwani.captain.admission.test");
let sequence = 0;
const bearer = "fixture-captain";
const customer = "fixture-customer";
const refresh = "fixture-refresh";
const accessKey = "bthwani.captain.synthetic-admission.v1";
const refreshKey = accessKey + ".refresh.v1";
const pendingKey = accessKey + ".pending.v1";
const session = { actorId: "fixture-actor", role: "captain", sessionExpiresAt: "2099-01-01T00:00:00Z" };

async function fixture(options = {}) {
  const stored = new Map(options.rotate ? [[accessKey, "previous-bearer"], [refreshKey, "previous-refresh"]] : []);
  const calls = [];
  const count = name => calls.filter(item => item === name).length;
  const issued = { accessToken: bearer, sessionExpiresAt: session.sessionExpiresAt };
  const dependencies = {
    "@bthwani/identity": {
      IdentityClientError,
      async verifyCustomerPhoneChallenge() { calls.push("phone"); return { accessToken: customer }; },
      async readVerifiedIdentitySession(_origin, token) {
        return token === customer ? { ...session, role: "customer" } : { ...session, actorId: options.actor ?? session.actorId };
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
      async establishPersistentIdentitySession() { calls.push("enroll"); return { refreshToken: refresh }; },
      async revokeVerifiedIdentitySession(_origin, token, signal) {
        assert.ok(!signal.aborted);
        calls.push("revoke:" + token);
      },
      async revokePersistentIdentitySession() { calls.push("revoke-refresh"); },
      async readPersistentIdentityRole(_origin, previous, _refresh, role, _signal, prepare, commit) {
        assert.equal(options.rotate, true);
        assert.equal(role, "captain");
        await prepare();
        assert.equal(await commit({ accessToken: bearer, refreshToken: refresh }, previous, true), true);
        return { session, bearer };
      },
      async issueCustomerPhoneChallenge() { return "fixture-ticket"; },
    },
    "@bthwani/dsh": {
      CaptainStandingError,
      async readApprovedCaptainStanding() { return { status: "APPROVED" }; },
      async readCaptainApplication() { throw new Error("unexpected application read"); },
      async requestCaptainApplication() { throw new Error("unexpected application mutation"); },
    },
    "react-native": { Platform: { OS: "android" } },
    "expo-secure-store": {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: "fixture-device",
      async getItemAsync(key) { return stored.get(key) ?? null; },
      async setItemAsync(key, value) { stored.set(key, value); },
      async deleteItemAsync(key) {
        if (key === pendingKey && options.markerDelete === "before") throw new Error("marker retained");
        stored.delete(key);
        if (key === pendingKey && options.markerDelete === "after") throw new Error("acknowledgement lost");
      },
    },
  };
  globalThis[fixtureKey] = dependencies;
  const n = ++sequence;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes("admission-transport.ts?fixture=") && Object.hasOwn(dependencies, specifier)) {
        const src = "const fixture = globalThis[Symbol.for('bthwani.captain.admission.test')][" + JSON.stringify(specifier) + "];\n" +
          Object.keys(dependencies[specifier]).map(name => "export const " + name + " = fixture." + name + ";").join("\n");
        return { url: "data:text/javascript," + encodeURIComponent(src) + "#fixture-" + n, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  const envKeys = ["EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN", "EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN"];
  const previous = envKeys.map(key => process.env[key]);
  let api;
  try {
    process.env[envKeys[0]] = "http://127.0.0.1:3201";
    process.env[envKeys[1]] = "http://127.0.0.1:3202";
    api = await import("./admission-transport.ts?fixture=" + n);
  } finally {
    hooks.deregister();
    delete globalThis[fixtureKey];
    envKeys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
  }
  return {
    stored, count,
    verify: () => api.verifyCaptainCode("fixture-ticket", "123456", new AbortController().signal),
    read: () => api.readCaptainAdmission(new AbortController().signal),
  };
}

test("unknown role admission never authorizes destructive reentry or local credentials", async () => {
  const h = await fixture({ admitError: new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN") });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("admit"), 1);
  assert.equal(h.count("resume"), 0);
  assert.equal(h.count("enroll"), 0);
  assert.equal(h.count("revoke:" + customer), 1);
  assert.equal(h.stored.size, 0);
});

test("only definitive 409 already-provisioned permits one role reentry", async () => {
  const h = await fixture({ admitError: new IdentityClientError(409, "ALREADY_PROVISIONED") });
  assert.deepEqual(await h.verify(), { state: "approved", session });
  assert.equal(h.count("admit"), 1);
  assert.equal(h.count("resume"), 1);
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.equal(h.stored.has(pendingKey), false);
  assert.equal(h.count("revoke:" + customer), 1);
});

test("mismatched conflict status is not permission to revoke existing sessions", async () => {
  const h = await fixture({ admitError: new IdentityClientError(400, "ALREADY_PROVISIONED") });
  await assert.rejects(h.verify());
  assert.equal(h.count("resume"), 0);
  assert.equal(h.stored.size, 0);
});

test("uncertain reentry never retries or enrolls a persistent credential", async () => {
  const h = await fixture({ admitError: new IdentityClientError(409, "ALREADY_PROVISIONED"),
    resumeError: new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN") });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.count("resume"), 1);
  assert.equal(h.count("enroll"), 0);
  assert.equal(h.stored.size, 0);
});

test("pending marker retained after deletion failure cannot report successful admission", async () => {
  const h = await fixture({ markerDelete: "before" });
  await assert.rejects(h.verify(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.stored.get(pendingKey), "in-flight");
  assert.equal(h.stored.has(accessKey), false);
  assert.equal(h.stored.has(refreshKey), false);
  assert.equal(h.count("revoke-refresh"), 1);
  assert.equal(h.count("revoke:" + bearer), 1);
});

test("lost acknowledgement after marker deletion preserves confirmed credentials", async () => {
  const h = await fixture({ markerDelete: "after" });
  assert.deepEqual(await h.verify(), { state: "approved", session });
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.equal(h.stored.has(pendingKey), false);
  assert.equal(h.count("revoke:" + bearer), 0);
});

test("cross-actor role issuance is rejected and revoked without enrolling", async () => {
  const h = await fixture({ actor: "different-actor" });
  await assert.rejects(h.verify(), { code: "PHONE_CHALLENGE_CONSUMED" });
  assert.equal(h.count("enroll"), 0);
  assert.equal(h.count("revoke:" + bearer), 1);
  assert.equal(h.count("revoke:" + customer), 1);
  assert.equal(h.stored.size, 0);
});

test("rotation also refuses to expose credentials while quarantine release is unconfirmed", async () => {
  const h = await fixture({ rotate: true, markerDelete: "before" });
  await assert.rejects(h.read(), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(h.stored.get(pendingKey), "refreshing");
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
});

test("rotation survives lost release acknowledgement when durable marker is absent", async () => {
  const h = await fixture({ rotate: true, markerDelete: "after" });
  const result = await h.read();
  assert.deepEqual(result.session, session);
  assert.equal(h.stored.get(accessKey), bearer);
  assert.equal(h.stored.get(refreshKey), refresh);
  assert.equal(h.stored.has(pendingKey), false);
});

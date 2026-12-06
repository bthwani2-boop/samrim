import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptainBrowserAdmission } from "./browser-admission.ts";

const identity = "http://identity.bthwani.localhost:3211";
const dsh = "http://dsh.bthwani.localhost:3212";
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const grant = Buffer.alloc(68, 7).toString("base64url");
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const session = () => ({ actorId: "captain-a", role: "captain", sessionExpiresAt: new Date(Date.now() + 60_000).toISOString() });
const standing = { actorId: "captain-a", status: "APPROVED", version: 3 };
function browser(t, origin = "http://captain.bthwani.localhost:8083", owner = dsh) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  return createCaptainBrowserAdmission(identity, owner);
}
const signal = () => new AbortController().signal;

test("unadmitted host cannot dispatch native or browser credentials", async t => {
  const app = browser(t, "http://localhost:8083");
  t.mock.method(globalThis, "fetch", async () => assert.fail("owner request from foreign origin"));
  assert.deepEqual(await app.read(signal()), { enabled: false, standingReady: false, recoveryRequired: false, session: null });
  await assert.rejects(app.requestCode("+967771234567", signal()), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(app.verify("ticket", "123456", signal()), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(app.leave(signal()), { code: "OWNER_UNAVAILABLE" });
});

test("unadmitted DSH destination blocks new admission but retains verified Identity logout", async t => {
  for (const owner of ["", "http://127.0.0.1:3212", "https://dsh.bthwani.localhost:3212", "http://dsh.bthwani.localhost:3212/", "http://dsh.bthwani.localhost", "http://dsh.bthwani.localhost:0"]) {
    await t.test(owner || "missing DSH origin", async t => {
      const app = browser(t, "http://captain.bthwani.localhost:8083", owner);
      const actor = session();
      let current = null;
      let deletions = 0;
      const network = t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(url, identity + "/v1/browser/sessions/current");
        if (init.method === "DELETE") {
          assert.equal(init.headers["X-Session-Context"], "captain:captain-a:" + familyId);
          deletions++;
          return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
        }
        return json({ enabled: true, renewalRequired: false, session: current, familyId: current ? familyId : null });
      });
      assert.deepEqual(await app.read(signal()), { enabled: true, standingReady: false, recoveryRequired: false, session: null });
      const before = network.mock.callCount();
      await assert.rejects(app.requestCode("fixture", signal()), { code: "OWNER_UNAVAILABLE" });
      await assert.rejects(app.verify("fixture", "fixture", signal()), { code: "OWNER_UNAVAILABLE" });
      assert.equal(network.mock.callCount(), before);
      current = actor;
      assert.deepEqual(await app.read(signal()), { enabled: true, standingReady: false, recoveryRequired: true, session: actor, familyId });
      await app.leave(signal(), actor.actorId, familyId);
      assert.equal(deletions, 1);
    });
  }
});

test("browser admission returns exact Identity projection and bound DSH standing", async t => {
  const app = browser(t);
  const actor = session();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([url, init.method]);
    if (url === identity + "/v1/browser/sessions/current") {
      assert.equal(init.credentials, "include");
      assert.equal(init.headers.Authorization, undefined);
      return json({ enabled: true, renewalRequired: false, session: actor, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Bthwani-Owner-Operation"], "getCurrentCaptainStanding");
      assert.equal(init.headers["X-Session-Context"], "captain:captain-a:" + familyId);
      return json({ grant, expiresAt: new Date(Date.now() + 15_000).toISOString() });
    }
    assert.equal(url, dsh + "/v1/captains/me/standing");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    return json(standing);
  });
  assert.deepEqual(await app.read(signal()), {
    enabled: true, standingReady: true, recoveryRequired: false, session: actor, familyId, standing,
  });
  assert.deepEqual(requests, [
    [identity + "/v1/browser/sessions/current", "GET"],
    [identity + "/v1/browser/sessions/current", "GET"],
    [identity + "/v1/browser/sessions/owner-grant", "POST"],
    [dsh + "/v1/captains/me/standing", "GET"],
    [identity + "/v1/browser/sessions/current", "GET"],
  ]);
});

test("DSH refusal gives only family-bound logout; replacement family is never retired", async t => {
  const app = browser(t);
  const actor = session();
  let current = familyId;
  let deletes = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "/v1/browser/sessions/current") {
      if (init.method === "DELETE") {
        deletes++;
        assert.equal(init.headers["X-Session-Context"], "captain:captain-a:" + familyId);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      return json({ enabled: true, renewalRequired: false, session: actor, familyId: current });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      return json({ grant, expiresAt: new Date(Date.now() + 15_000).toISOString() });
    }
    assert.equal(url, dsh + "/v1/captains/me/standing");
    return json({ error: "CAPTAIN_NOT_ELIGIBLE" }, 403);
  });
  const denied = await app.read(signal());
  assert.deepEqual(denied, { enabled: true, standingReady: true, recoveryRequired: true, session: actor, familyId });
  await assert.rejects(app.leave(signal(), actor.actorId), { code: "CAPTAIN_CONTEXT_CHANGED" });
  current = replacement;
  await assert.rejects(app.leave(signal(), actor.actorId, denied.familyId), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(app.read(signal(), { actorId: actor.actorId, familyId }), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(deletes, 0);
  current = familyId;
  await app.leave(signal(), actor.actorId, denied.familyId);
  assert.equal(deletes, 1);
});

test("browser guest and phone verification remain owner-managed, no application bearer", async t => {
  const app = browser(t);
  const actor = session();
  const calls = [];
  let installed = false;
  const ticket = "a".repeat(48);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.method]);
    assert.equal(init.headers.Authorization, undefined);
    if (url === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: installed ? actor : null, familyId: installed ? familyId : null });
    }
    if (url === identity + "/v1/customer-auth/phone-challenges") {
      assert.equal(init.credentials, "omit");
      assert.deepEqual(JSON.parse(init.body), { phone: "+967771234567" });
      return json({ ticket }, 201);
    }
    assert.equal(url, identity + "/v1/browser/sessions/phone-verification");
    assert.deepEqual(JSON.parse(init.body), { ticket, code: "123456" });
    installed = true;
    return json({ enabled: true, renewalRequired: false, session: actor, familyId });
  });
  assert.deepEqual(await app.read(signal()), { enabled: true, standingReady: true, recoveryRequired: false, session: null });
  assert.equal(await app.requestCode("+967771234567", signal()), ticket);
  assert.deepEqual(await app.verify(ticket, "123456", signal()), { state: "approved", session: actor, familyId });
  assert.equal(calls.length, 6);
});

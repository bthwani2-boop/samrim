import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDshBrowserOrigin, settleDshOwnerRefusal } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { createCaptainDispatchClient } from "./dispatch-transport.web.ts";

const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const grant = Buffer.alloc(68, 7).toString("base64url");
const actorId = "captain-a";
const standing = { actorId, status: "APPROVED", version: 3 };
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

test("browser dispatch settles authentic refusal within current standing and family, never unknown outcomes", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://captain.bthwani.localhost:8083" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const session = { actorId, role: "captain", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  let scenario = "conflict", dispatched = false, mutations = 0;
  const shortened = Date.parse(session.sessionExpiresAt) - 20000;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "/v1/browser/sessions/current") return json({ enabled: true, renewalRequired: false, session: dispatched ? { ...session, sessionExpiresAt: new Date(shortened).toISOString() } : session, familyId: dispatched && scenario === "family" ? replacement : familyId });
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "captain:" + actorId + ":" + familyId);
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    if (url === dsh + "/v1/captains/me/standing") return json(dispatched && scenario === "standing" ? { ...standing, version: 4 } : standing);
    assert.match(url, /\/v1\/captains\/me\/dispatch-offers\/offer-test\/(accept|decline)$/);
    assert.equal(init.method, "POST");
    dispatched = true;
    mutations++;
    return scenario === "unavailable" ? json({ error: "OWNER_UNAVAILABLE" }, 503) : json({ error: "DISPATCH_CONFLICT" }, 409);
  });
  const client = createCaptainDispatchClient(session, familyId);
  const signal = () => new AbortController().signal;
  const accept = () => client.acceptOffer(standing, "offer-test", "assign-test", "operation-test", signal());
  const decline = () => client.declineOffer(standing, "offer-test", "operation-test", signal());
  const settled = error => {
    assert.equal(error.code, "DISPATCH_CONFLICT");
    assert.ok(error.settledExpiresAt > Date.now());
    assert.equal(error.settledExpiresAt, shortened);
    assert.ok(settleDshOwnerRefusal(error, error.settledExpiresAt));
    return true;
  };
  await assert.rejects(accept(), settled);
  dispatched = false;
  await assert.rejects(decline(), settled);
  for (const change of ["standing", "family", "unavailable"]) {
    dispatched = false;
    scenario = change;
    await assert.rejects(accept(), { code: "OPERATION_RESULT_UNKNOWN" });
  }
  assert.equal(mutations, 5);
});

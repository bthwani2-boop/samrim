import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { acknowledgeCaptainNotification, readCaptainNotifications } from "./inbox-transport.web.ts";

const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const grant = Buffer.alloc(68, 7).toString("base64url");
const event = "captain-standing-3";
const actorId = "captain-a";
const standing = { actorId, status: "APPROVED", version: 3 };
const page = { actorId, items: [], unreadCount: 0 };
const json = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });
const signal = () => new AbortController().signal;

test("Captain browser inbox brackets owner operations with the same approved family and standing", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://captain.bthwani.localhost:8083" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const session = { actorId, role: "captain", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  let currentFamily = familyId, currentStanding = standing, change = "", mutationCount = 0;
  const operations = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "/v1/browser/sessions/current") return json({ enabled: true, renewalRequired: false, session, familyId: currentFamily });
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"], "captain:" + actorId + ":" + familyId);
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    if (url === dsh + "/v1/captains/me/standing") return json(currentStanding);
    if (url === dsh + "/v1/actors/me/notifications") {
      if (change === "standing") currentStanding = { ...standing, version: 4 };
      return json(page);
    }
    assert.equal(url, dsh + "/v1/actors/me/notifications/" + event + "/read");
    assert.equal(init.method, "POST");
    mutationCount++;
    if (change === "family") currentFamily = replacement;
    return json({ actorId, id: event, read: true });
  });
  await assert.rejects(readCaptainNotifications(signal(), standing, session, undefined), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(operations.length, 0);
  assert.deepEqual((await readCaptainNotifications(signal(), standing, session, familyId)).value, page);
  assert.deepEqual(operations, ["getCurrentCaptainStanding", "listCurrentActorNotifications", "getCurrentCaptainStanding"]);
  assert.deepEqual((await acknowledgeCaptainNotification(signal(), standing, session, familyId, event)).value, { actorId, id: event, read: true });
  assert.equal(mutationCount, 1);
  change = "standing";
  await assert.rejects(readCaptainNotifications(signal(), standing, session, familyId), { code: "CAPTAIN_CONTEXT_CHANGED" });
  currentStanding = standing;
  change = "family";
  await assert.rejects(acknowledgeCaptainNotification(signal(), standing, session, familyId, event), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(mutationCount, 2);
  await assert.rejects(acknowledgeCaptainNotification(signal(), standing, session, familyId, event), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(mutationCount, 2);
});

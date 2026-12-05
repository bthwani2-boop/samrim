import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserMerchantAgreement } from "./isolated-agreement-command.ts";
import { readBrowserOwner, requestIsolatedAgreementCommand } from "./transport.ts";

const identity = "http://identity.bthwani.localhost:3211";
const wlt = "http://wlt.bthwani.localhost:3213";
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const actorId = "merchant-a";
const grant = Buffer.alloc(68, 7).toString("base64url");
const native = Buffer.alloc(32, 8).toString("base64url");
const signal = () => new AbortController().signal;
const storeId = "store-a";
const path = "/v1/merchants/stores/store-a/commercial-agreement";
const command = { version: 1, proposalOperationId: "proposal-001", operationId: "decision-001", decision: "ACCEPTED", reason: "accepted" };
const receipt = { storeId, version: 1, proposalOperationId: "proposal-001", operationId: "decision-001", state: "RECORDED" };
const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });

function setup(t) {
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  return { actorId, role: "merchant", familyId, sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
}

test("Merchant browser uses exact grants, same immutable decision and current family", async t => {
  const session = setup(t);
  let currentFamily = familyId, mode = "valid", allowed = true;
  const operations = [], writes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const address = String(url);
    if (address === identity + "/v1/browser/sessions/current") {
      assert.equal(init.credentials, "include");
      return json({ enabled: true, renewalRequired: false, session: { actorId, role: "merchant", sessionExpiresAt: session.sessionExpiresAt }, familyId: currentFamily });
    }
    if (address === identity + "/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"], "merchant:" + actorId + ":" + familyId);
      if (mode === "withdraw") allowed = false;
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    assert.equal(init.redirect, "error");
    if (address === wlt + path) {
      assert.equal(init.method, "GET");
      return json({ storeId, proposal: null });
    }
    assert.equal(address, wlt + path + "/decisions");
    assert.equal(init.method, "POST");
    writes.push(JSON.parse(init.body));
    if (mode === "lost") throw new Error("response lost");
    if (mode === "replaced") currentFamily = replacement;
    if (mode === "conflict") return json({ error: "DECISION_CONFLICT" }, 409);
    return json({ ...receipt, state: mode === "retry" ? "REPLAYED" : "RECORDED" });
  });
  const owner = createBrowserMerchantAgreement(identity, wlt, session);
  assert.deepEqual(await owner.review(storeId, signal()), { storeId, proposal: null });
  const decide = () => owner.decide(storeId, command, signal(), () => allowed);
  assert.deepEqual(await decide(), receipt);
  mode = "lost";
  await assert.rejects(decide(), { outcome: "UNCONFIRMED" });
  mode = "retry";
  assert.equal((await decide()).state, "REPLAYED");
  assert.deepEqual(writes, [command, command, command]);
  mode = "conflict";
  await assert.rejects(decide(), { outcome: "REJECTED", status: 409 });
  mode = "withdraw";
  await assert.rejects(decide(), { outcome: "NOT_SENT" });
  assert.equal(writes.length, 4);
  allowed = true;
  mode = "replaced";
  await assert.rejects(decide(), { outcome: "UNCONFIRMED" });
  const sent = writes.length;
  await assert.rejects(decide(), { outcome: "NOT_SENT" });
  assert.equal(writes.length, sent);
  assert.equal(operations[0], "getOwnedMerchantCommercialAgreementReview");
  assert.ok(operations.slice(1).every(op => op === "recordIsolatedMerchantAgreementDecision"));
});

test("Merchant browser rejects unauthorized route and native token before financial dispatch", async t => {
  setup(t);
  t.mock.method(globalThis, "fetch", async () => assert.fail("invalid financial request dispatched"));
  await assert.rejects(requestIsolatedAgreementCommand(wlt, native, path + "/decisions", JSON.stringify(command), signal(), "merchant"), { status: 401 });
  await assert.rejects(requestIsolatedAgreementCommand(wlt, grant, "/v1/operators/stores/store-a/commercial-agreement/decisions", JSON.stringify(command), signal(), "merchant"), { status: 403 });
  await assert.rejects(readBrowserOwner(wlt, grant, "merchant", "/v1/wallets/me", signal()), { status: 403 });
  await assert.rejects(createBrowserMerchantAgreement(identity, "http://127.0.0.1:3213", setup(t)).decide(storeId, command, signal(), () => true), { outcome: "NOT_SENT" });
});

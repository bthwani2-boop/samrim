import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { identityOperations } from "@bthwani/identity";
import { GET as getComposition, POST as postComposition } from "../../../app/api/customer-auth/checkout-composition+api.ts";
import { GET, POST } from "../../../app/api/customer-auth/checkout-intent+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";

const actorId = "customer-a", storeId = "store-a", operationId = "intent-operation";
const browser = "http://localhost:18101", path = "/api/customer-auth/checkout-intent";
const token = Buffer.alloc(32, 14).toString("base64url");
const input = { expectedCartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP" };
const receipt = { checkoutId: "checkout-0123456789abcdef0123456789abcdef", operationId, actorId, storeId,
  cartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP", status: "INTENT_RECORDED" };
const query = "?storeId=store-a&operationId=intent-operation";
function request(method, body = input, extra = {}, search = query) {
  return new Request(browser + path + search, { method, headers: {
    Host: new URL(browser).host, Origin: browser, "Sec-Fetch-Site": "same-origin",
    Cookie: customerCookieName(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN) + "=" + token + "|" + encodeURIComponent(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN) + "|" + encodeURIComponent(actorId),
    "X-Customer-Context": actorId, ...(method === "POST" ? { "Content-Type": "application/json" } : {}), ...extra,
  }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
async function owners(t, expectedPath = "/v1/carts/store-a/checkout-intents/" + operationId) {
  let status = 200, value = receipt, revoked = false, revokeAfter = false, identityStatus = 200, identityActor = actorId, afterActor = actorId;
  const calls = [];
  const send = (res, code, data) => {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  };
  const identity = await listen(t, (req, res) => {
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    if (revoked) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
      return send(res, 401, { error: "UNAUTHORIZED" });
    }
    if (identityStatus !== 200) return send(res, identityStatus, { error: "OWNER_UNAVAILABLE" });
    return send(res, 200, { actorId: calls.length ? afterActor : identityActor, role: "customer", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() });
  });
  const owner = await listen(t, async (req, res) => {
    assert.equal(req.url, expectedPath);
    assert.equal(req.headers.authorization, "Bearer " + token);
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, body: body ? JSON.parse(body) : null });
    if (revokeAfter) revoked = true;
    send(res, status, value);
  });
  const config = { BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identity, BTHWANI_ISOLATED_DSH_ORIGIN: owner };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [key, val] of Object.entries(previous)) { if (val === undefined) delete process.env[key]; else process.env[key] = val; } });
  return { calls, set: (code, payload) => { status = code; value = payload; }, revoke: () => { revokeAfter = true; }, identityFailure: () => { identityStatus = 503; }, changeActor: () => { afterActor = "customer-b"; } };
}
async function check(response, status, value) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), value);
}

test("multi-store browser commands recover the original children and suppress a post-dispatch logout", async t => {
  const state = await owners(t, `/v1/customers/me/multi-store-checkouts/${operationId}`);
  const receiptB = { ...receipt, storeId: "store-b", operationId: "intent-operation-b", checkoutId: "checkout-0123456789abcdef0123456789abcdea" };
  const composition = { parentCheckoutId: "multi-checkout-00000000000000000000000000000001", actorId, operationId,
    children: [receipt, receiptB], status: "COMPOSITION_RECORDED" };
  const children = composition.children.map(({ storeId, operationId }) => ({ storeId, operationId }));
  const make = (method, body = { children: [...children].reverse() }, search = `?operationId=${operationId}`) =>
    new Request(`${browser}/api/customer-auth/checkout-composition${search}`, { method, headers: {
      Host: new URL(browser).host, Origin: browser, "Sec-Fetch-Site": "same-origin",
      Cookie: `${customerCookieName(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN)}=${token}|${encodeURIComponent(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN)}|${encodeURIComponent(actorId)}`, "X-Customer-Context": actorId,
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });

  await check(await postComposition(make("POST", { children: [children[0], children[0]] })), 400, { error: "INVALID_REQUEST" });
  await check(await getComposition(make("GET", undefined, `?operationId=${operationId}&operationId=other`)), 400, { error: "INVALID_REQUEST" });
  assert.deepEqual(state.calls, []);
  state.set(404, { error: "CHECKOUT_COMPOSITION_NOT_FOUND" });
  await check(await getComposition(make("GET")), 404, { error: "CHECKOUT_COMPOSITION_NOT_FOUND" });
  state.set(200, composition);
  await check(await postComposition(make("POST")), 200, composition);
  await check(await getComposition(make("GET")), 200, composition);
  assert.deepEqual(state.calls.slice(1), [{ method: "POST", body: { children } }, { method: "GET", body: null }]);
  state.set(200, { ...composition, children: [receipt, { ...receiptB, operationId: "different-child" }] });
  await check(await postComposition(make("POST")), 503, { error: "OPERATION_RESULT_UNKNOWN" });
  state.set(200, composition);
  state.revoke();
  await check(await postComposition(make("POST")), 503, { error: "OPERATION_RESULT_UNKNOWN" });
  await check(await getComposition(make("GET")), 401, { error: "UNAUTHORIZED" });
});
test("intent boundary records and recovers the original nonpayable receipt", async t => {
  const state = await owners(t);
  await check(await POST(request("POST")), 200, receipt);
  await check(await GET(request("GET")), 200, receipt);
  assert.deepEqual(state.calls, [{ method: "POST", body: input }, { method: "GET", body: null }]);
});
test("denied requests never reach DSH", async t => {
  const state = await owners(t);
  for (const [req, code] of [
    [request("POST", input, { Origin: "http://foreign.test" }), 403],
    [request("POST", input, { Authorization: "Bearer forged" }), 403],
    [request("POST", input, { "X-Customer-Context": "other" }), 403],
    [request("POST", input, { Cookie: "" }), 401],
    [request("POST", { ...input, totalYer: "100" }), 400],
    [request("POST", input, {}, query + "&operationId=duplicate"), 400],
    [request("GET", input, {}, "?storeId=store-a&operationId=short"), 400],
    [request("GET", input, { "Content-Type": "application/json" }), 400],
    [request("POST", input, { "Content-Encoding": "gzip" }), 400],
  ]) assert.equal((await (req.method === "GET" ? GET(req) : POST(req))).status, code);
  assert.deepEqual(state.calls, []);
});
test("write ambiguity and read absence remain distinct", async t => {
  const state = await owners(t);
  state.set(409, { error: "CHECKOUT_INTENT_CONFLICT" });
  await check(await POST(request("POST")), 409, { error: "CHECKOUT_INTENT_CONFLICT" });
  state.set(503, { error: "OPERATION_RESULT_UNKNOWN" });
  await check(await POST(request("POST")), 503, { error: "OPERATION_RESULT_UNKNOWN" });
  state.set(404, { error: "CHECKOUT_INTENT_NOT_FOUND" });
  await check(await GET(request("GET")), 404, { error: "CHECKOUT_INTENT_NOT_FOUND" });
  state.set(200, { ...receipt, actorId: "other" });
  await check(await POST(request("POST")), 503, { error: "OPERATION_RESULT_UNKNOWN" });
  await check(await GET(request("GET")), 503, { error: "OWNER_UNAVAILABLE" });
});
test("revocation after dispatch hides receipt and preserves unknown write result", async t => {
  const state = await owners(t);
  state.revoke();
  await check(await POST(request("POST")), 503, { error: "OPERATION_RESULT_UNKNOWN" });
  await check(await GET(request("GET")), 401, { error: "UNAUTHORIZED" });
  assert.equal(state.calls.length, 1);
});
test("read revocation after dispatch hides the receipt", async t => {
  const state = await owners(t);
  state.revoke();
  await check(await GET(request("GET")), 401, { error: "UNAUTHORIZED" });
  assert.equal(state.calls.length, 1);
});
test("configuration and malformed representations fail before owner dispatch", async t => {
  const state = await owners(t);
  for (const search of ["?storeId=bad%2Fstore&operationId=intent-operation",
    "?storeId=store-a&extra=x", "?storeId=store-a&operationId=invalid%2Foperation",
    "?storeId=store-a&operationId=" + "a".repeat(129)]) {
    assert.equal((await GET(request("GET", input, {}, search))).status, 400);
  }
  assert.equal((await GET(request("GET", input, { "X-Customer-Context": "" }))).status, 400);
  assert.equal((await POST(request("POST", input, { "Content-Type": "text/plain" }))).status, 400);
  const owner = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  for (const invalid of ["https://example.test", process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN, "http://127.0.0.1:99999"]) {
    process.env.BTHWANI_ISOLATED_DSH_ORIGIN = invalid;
    assert.equal((await GET(request("GET"))).status, 503);
  }
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN = owner;
  state.identityFailure();
  await check(await GET(request("GET")), 503, { error: "OWNER_UNAVAILABLE" });
  assert.deepEqual(state.calls, []);
});
test("actor changes during an owner exchange suppress the result", async t => {
  const state = await owners(t);
  state.changeActor();
  await check(await POST(request("POST")), 503, { error: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(state.calls.length, 1);
});
test("actor changes during readback deny the receipt", async t => {
  const state = await owners(t);
  state.changeActor();
  await check(await GET(request("GET")), 401, { error: "UNAUTHORIZED" });
  assert.equal(state.calls.length, 1);
});

test("directory uses only scoped owner GET and exact cursor", async t => {
  const state = await owners(t, "/v1/carts/store-a/checkout-intents?after=intent-operation");
  const page = { actorId, storeId, intents: [] };
  state.set(200, page);
  await check(await GET(request("GET", input, {}, "?storeId=store-a&after=intent-operation")), 200, page);
  for (const search of ["?storeId=store-a&after=short", query + "&after=intent-operation",
    "?storeId=store-a&after=intent-operation&after=other-operation", "?storeId=store-a&extra=1"]) {
    assert.equal((await GET(request("GET", input, {}, search))).status, 400);
  }
  assert.equal((await POST(request("POST", input, {}, "?storeId=store-a"))).status, 400);
  assert.equal(state.calls.length, 1);
  state.set(200, { ...page, actorId: "other" });
  await check(await GET(request("GET", input, {}, "?storeId=store-a&after=intent-operation")), 503, { error: "OWNER_UNAVAILABLE" });
  state.set(404, { error: "CHECKOUT_INTENT_NOT_FOUND" });
  await check(await GET(request("GET", input, {}, "?storeId=store-a&after=intent-operation")), 503, { error: "OWNER_UNAVAILABLE" });
});
test("first directory page is not an exact receipt and cannot survive revocation", async t => {
  const state = await owners(t, "/v1/carts/store-a/checkout-intents");
  const page = { actorId, storeId, intents: [receipt] };
  state.set(200, page);
  await check(await GET(request("GET", input, {}, "?storeId=store-a")), 200, page);
  state.revoke();
  await check(await GET(request("GET", input, {}, "?storeId=store-a")), 401, { error: "UNAUTHORIZED" });
});

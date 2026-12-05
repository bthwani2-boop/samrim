import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { GET, PATCH, POST } from "../../../app/api/admission+api.ts";

const browser = "http://localhost:18102";
const actor = "fixture-merchant-a";
const token = Buffer.alloc(32, 12).toString("base64url");
const id = "00000000-0000-4000-8000-000000000001";
const cursor = "00000000-0000-4000-8000-000000000000";
const employee = {
  id, displayName: "Synthetic employee", department: "Operations",
  jobTitle: "Coordinator", startDate: "2026-01-01", endDate: null, version: 1,
};
const ended = { ...employee, endDate: "2027-01-01" };
const audit = { employeeId: id, registeredByActorId: actor, recordedAt: "2026-11-24T18:00:00Z" };
const registration = { operationId: id, displayName: employee.displayName, department: employee.department,
  jobTitle: employee.jobTitle, startDate: employee.startDate };
const path = "/v1/stores/store-a/employees";
const before = { displayName: employee.displayName, department: employee.department, jobTitle: employee.jobTitle };
const change = { expectedVersion: 1, profile: { ...before, jobTitle: "Supervisor" }, reason: "Correct title" };
const event = { employeeId: id, version: 2, changedByActorId: actor, recordedAt: audit.recordedAt, reason: change.reason, before, after: change.profile };
const history = { items: [event], nextBeforeVersion: null };
const page = item => ({ items: [item], nextCursor: null });

async function listen(t, handler) {
  const errors = [];
  const server = createServer((req, res) => {
    void (async () => {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const reply = await handler(req, body);
        res.writeHead(reply.status ?? 200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...reply.headers });
        res.end(JSON.stringify(reply.body));
      } catch (error) {
        errors.push(error);
        res.writeHead(500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end('{"code":"FIXTURE_ERROR"}');
      }
    })();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(errors, []);
  });
  return "http://127.0.0.1:" + server.address().port;
}

// Real browser route and SDK dispatch over disposable loopback HTTP.
// These are synthetic owners, not live Identity, DSH, or database acceptance.
async function fixture(t) {
  const identityCalls = [], ownerCalls = [];
  let active = true;
  let sessionActor = actor;
  let outcome = "normal";
  let revokeAfter = false;
  const identity = await listen(t, req => {
    identityCalls.push({ path: req.url, method: req.method });
    assert.equal(req.url, "/v1/sessions/current");
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, "Bearer " + token);
    return active ? { body: { actorId: sessionActor, role: "merchant", sessionExpiresAt: new Date(Date.now() + 600_000).toISOString() } }
      : { status: 401, body: { error: "UNAUTHORIZED" }, headers: {"WWW-Authenticate": 'Bearer realm="identity"'} };
  });
  const dsh = await listen(t, (req, body) => {
    const url = new URL(req.url, "http://localhost");
    const method = req.method;
    const input = body ? JSON.parse(body) : undefined;
    ownerCalls.push({ path: url.pathname + url.search, method, input });
    assert.equal(req.headers.authorization, "Bearer " + token);
    if (revokeAfter) active = false;
    if ((url.pathname === "/v1/stores/store-b/employees" || url.pathname.startsWith("/v1/stores/store-b/employees/")) || outcome === "denied") {
      return { status: 403, body: { code: "EMPLOYEE_SCOPE_FORBIDDEN" } };
    }
    assert.ok([path, path + "/" + id, path + "/" + id + "/registration-audit", path + "/" + id + "/profile-changes"].includes(url.pathname));
    if (method === "PATCH") {
      assert.equal(url.pathname, path + "/" + id);
      assert.deepEqual(input, change);
      if (outcome === "profile-conflict") return { status: 409, body: { code: "EMPLOYEE_PROFILE_CONFLICT" } };
      if (outcome === "invalid-profile-receipt") return { body: { ...event, changedByActorId: "other" } };
      return { body: event };
    }
    if (url.pathname.endsWith("/profile-changes")) {
      assert.equal(method, "GET");
      return { body: url.searchParams.has("beforeVersion") ? { items: [], nextBeforeVersion: null } : history };
    }
    if (method === "POST") {
      assert.equal(url.pathname, path);
      if (outcome === "conflict") return { status: 409, body: { code: "EMPLOYEE_OPERATION_REUSED" } };
      if (outcome === "unrecognized-conflict") return { status: 409, body: { code: "EMPLOYEE_CONFLICT" } };
      if (outcome === "unavailable") return { status: 503, body: { code: "OWNER_UNAVAILABLE" } };
      if (outcome === "invalid-receipt") return { body: { id: "not-an-id" } };
      return { body: { id } };
    }
    assert.equal(method, "GET");
    if (url.pathname.endsWith("/registration-audit")) {
      return { body: outcome === "invalid-audit" ? { ...audit, employeeId: cursor } : audit };
    }
    if (url.pathname === path + "/" + id) {
      return { body: outcome === "invalid-detail" ? { ...employee, id: cursor } : employee };
    }
    const item = url.searchParams.get("endState") === "HAS_END_DATE" ? ended : employee;
    return { body: page(outcome === "mismatched-filter" ? employee : item) };
  });
  const config = { BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_MERCHANT_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identity, EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN: dsh, BTHWANI_ISOLATED_WLT_ORIGIN: "" };
  const old = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const saved = "identity." + Buffer.from(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN).toString("hex") + ".bthwani_merchant_admission=" + token + "|" + encodeURIComponent(identity) + "|" + encodeURIComponent(actor);
  const request = (query, { method = "GET", context = actor, cookie = saved, body, headers = {} } = {}) =>
    new Request(browser + "/api/admission?" + query, {
      method,
      headers: { Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
        ...(method === "GET" ? {} : { Origin: browser }),
        ...(context === null ? {} : { "X-Merchant-Context": context }),
        ...(cookie === null ? {} : { Cookie: cookie }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { request, identityCalls, ownerCalls, outcome: value => { outcome = value; },
    revoke: () => { revokeAfter = true; }, switchActor: value => { sessionActor = value; } };
}

async function expectReply(response, status, expected) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), expected);
}

test("employee browser directory preserves exact employer, end-date filter and continuation", async t => {
  const f = await fixture(t);
  for (const [query, suffix, item] of [
    ["employees=store-a", "", employee],
    ["employees=store-a&endState=NO_END_DATE", "?endState=NO_END_DATE", employee],
    ["employees=store-a&cursor=" + cursor + "&endState=HAS_END_DATE", "?cursor=" + cursor + "&endState=HAS_END_DATE", ended],
  ]) {
    await expectReply(await GET(f.request(query)), 200, { employees: { actorId: actor, storeId: "store-a", page: page(item) } });
    assert.deepEqual(f.ownerCalls.at(-1), { path: path + suffix, method: "GET", input: undefined });
  }
  assert.equal(f.identityCalls.length, 6);
  f.outcome("mismatched-filter");
  await expectReply(await GET(f.request("employees=store-a&endState=HAS_END_DATE")), 503, { code: "OWNER_UNAVAILABLE" });
  await expectReply(await GET(f.request("employees=store-b")), 403, { code: "EMPLOYEE_SCOPE_FORBIDDEN" });
});

test("employee browser rejects ambiguous selectors and unbound or foreign caller context before owner dispatch", async t => {
  const f = await fixture(t);
  for (const query of [
    "employees=store-a&endState=ACTIVE", "employees=store-a&endState=",
    "employees=store-a&endState=NO_END_DATE&endState=HAS_END_DATE",
    "employees=store-a&employees=store-b", "employees=store-a&cursor=bad",
    "employees=store-a&employeeId=" + id + "&cursor=" + cursor,
    "employees=store-a&employeeId=" + id + "&endState=NO_END_DATE",
    "employees=store-a&employerId=store-b", "employees=store-a&employeeId=bad",
  ]) await expectReply(await GET(f.request(query)), 400, { code: "INVALID_REQUEST" });
  await expectReply(await POST(f.request("employees=store-a&endState=NO_END_DATE", { method: "POST", body: registration })), 400, { code: "INVALID_REQUEST" });
  await expectReply(await GET(f.request("employees=store-a", { cookie: null })), 401, { code: "UNAUTHORIZED" });
  await expectReply(await GET(f.request("employees=store-a", { cookie: "identity." + Buffer.from(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN).toString("hex") + ".bthwani_merchant_admission=" + token })), 400, { code: "INVALID_REQUEST" });
  await expectReply(await GET(f.request("employees=store-a", { context: null })), 403, { code: "MERCHANT_CONTEXT_CHANGED" });
  await expectReply(await GET(f.request("employees=store-a", { headers: { "Sec-Fetch-Site": "cross-site" } })), 403, { code: "FORBIDDEN" });
  assert.deepEqual(f.identityCalls, []);
  await expectReply(await GET(f.request("employees=store-a", { context: "fixture-merchant-b" })), 403, { code: "MERCHANT_CONTEXT_CHANGED" });
  f.switchActor("fixture-merchant-b");
  await expectReply(await GET(f.request("employees=store-a")), 403, { code: "FORBIDDEN" });
  assert.deepEqual(f.ownerCalls, []);
});

test("employee browser detail rejects malformed owner records and audit attribution", async t => {
  const f = await fixture(t);
  const query = "employees=store-a&employeeId=" + id;
  await expectReply(await GET(f.request(query)), 200, { employees: { actorId: actor, storeId: "store-a", detail: { employee, audit } } });
  assert.deepEqual(f.ownerCalls.map(call => call.path), [path + "/" + id, path + "/" + id + "/registration-audit"]);
  f.outcome("invalid-detail");
  await expectReply(await GET(f.request(query)), 503, { code: "OWNER_UNAVAILABLE" });
  assert.equal(f.ownerCalls.at(-1).path, path + "/" + id);
  f.outcome("invalid-audit");
  await expectReply(await GET(f.request(query)), 503, { code: "OWNER_UNAVAILABLE" });
});

test("employee browser withholds a private page when Identity revokes the session after owner dispatch", async t => {
  const f = await fixture(t);
  f.revoke();
  await expectReply(await GET(f.request("employees=store-a")), 401, { code: "UNAUTHORIZED" });
  assert.equal(f.ownerCalls.length, 1);
  assert.equal(f.identityCalls.length, 2);
});

test("employee browser registration preserves operation identity and distinguishes definite from uncertain results", async t => {
  const f = await fixture(t);
  const submit = body => POST(f.request("employees=store-a", { method: "POST", body }));
  await expectReply(await submit({ ...registration, employerId: "store-b" }), 400, { code: "INVALID_REQUEST" });
  const ambiguous = new Request(f.request("employees=store-a", { method: "POST", body: registration }), {
    body: '{"displayName":"Different",' + JSON.stringify(registration).slice(1),
  });
  await expectReply(await POST(ambiguous), 400, { code: "INVALID_REQUEST" });
  assert.deepEqual(f.ownerCalls, []);
  for (let i = 0; i < 2; i++) {
    await expectReply(await submit(registration), 200, { employee: { actorId: actor, storeId: "store-a", id } });
  }
  assert.deepEqual(f.ownerCalls.map(call => call.input), [registration, registration]);
  for (const [mode, status, code] of [
    ["conflict", 409, "EMPLOYEE_OPERATION_REUSED"], ["unrecognized-conflict", 503, "OPERATION_RESULT_UNKNOWN"], ["denied", 403, "EMPLOYEE_SCOPE_FORBIDDEN"],
    ["unavailable", 503, "OPERATION_RESULT_UNKNOWN"], ["invalid-receipt", 503, "OPERATION_RESULT_UNKNOWN"],
  ]) {
    f.outcome(mode);
    const before = f.ownerCalls.length;
    await expectReply(await submit(registration), status, { code });
    assert.equal(f.ownerCalls.length, before + 1, "the BFF must not retry a registration");
  }
  f.outcome("normal");
  f.revoke();
  const before = f.ownerCalls.length;
  await expectReply(await submit(registration), 503, { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.ownerCalls.length, before + 1);
  assert.deepEqual(f.ownerCalls.at(-1).input, registration);
});


test("employee browser profile correction and history preserve actor, store, version and exact command", async t => {
  const f = await fixture(t);
  const query = "employees=store-a&employeeId=" + id;
  const submit = body => PATCH(f.request(query, { method: "PATCH", body }));
  await expectReply(await PATCH(f.request(query + "&cursor=" + cursor, { method: "PATCH", body: change })), 400, { code: "INVALID_REQUEST" });
  await expectReply(await submit({ ...change, employerId: "store-b" }), 400, { code: "EMPLOYEE_PROFILE_INVALID" });
  await expectReply(await PATCH(f.request(query, { method: "PATCH", body: change, headers: { Origin: "https://foreign.test" } })), 403, { code: "FORBIDDEN" });
  assert.deepEqual(f.ownerCalls, []);
  for (let i = 0; i < 2; i++) await expectReply(await submit(change), 200, { employee: { actorId: actor, storeId: "store-a", event } });
  assert.deepEqual(f.ownerCalls.slice(-2).map(call => call.input), [change, change]);
  const historyQuery = "employeeHistory=store-a&employeeId=" + id;
  await expectReply(await GET(f.request(historyQuery)), 200, { employees: { actorId: actor, storeId: "store-a", history } });
  await expectReply(await GET(f.request(historyQuery + "&beforeVersion=2")), 200, { employees: { actorId: actor, storeId: "store-a", history: { items: [], nextBeforeVersion: null } } });
  assert.equal(f.ownerCalls.at(-1).path, path + "/" + id + "/profile-changes?beforeVersion=2");
  for (const suffix of ["&beforeVersion=01", "&beforeVersion=1", "&beforeVersion=9007199254740992", "&beforeVersion=2&beforeVersion=3", "&cursor=" + cursor]) {
    const count = f.ownerCalls.length;
    await expectReply(await GET(f.request(historyQuery + suffix)), 400, { code: "INVALID_REQUEST" });
    assert.equal(f.ownerCalls.length, count);
  }
  await expectReply(await PATCH(f.request("employees=store-b&employeeId=" + id, { method: "PATCH", body: change })), 403, { code: "EMPLOYEE_SCOPE_FORBIDDEN" });
  await expectReply(await GET(f.request("employeeHistory=store-b&employeeId=" + id)), 403, { code: "EMPLOYEE_SCOPE_FORBIDDEN" });
  f.outcome("profile-conflict");
  await expectReply(await submit(change), 409, { code: "EMPLOYEE_PROFILE_CONFLICT" });
  f.outcome("invalid-profile-receipt");
  await expectReply(await submit(change), 503, { code: "OPERATION_RESULT_UNKNOWN" });
  f.outcome("normal");
  f.revoke();
  await expectReply(await submit(change), 503, { code: "OPERATION_RESULT_UNKNOWN" });
});

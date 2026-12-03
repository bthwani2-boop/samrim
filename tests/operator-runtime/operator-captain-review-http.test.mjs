import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { identityOperatorPermissions } from "../../services/identity/clients/types.ts";
import { freePort, operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";

const token = Buffer.alloc(32, 7).toString("base64url");
const replacementToken = Buffer.alloc(32, 8).toString("base64url");
const captain = "captain-synthetic";
const operator = "operator-synthetic";
const replacement = "operator-replacement";

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

test("real Operator Next Captain review BFF enforces live scope, origin and owner versioned write", {
  timeout: 70000,
}, async t => {
  const { app: panel, nextCli, mode, env } = operatorInvocation([]);
  const expiry = new Date(Date.now() + 15 * 60000).toISOString();
  let allowed = true;
  let identityAvailable = true;
  let unknownReply = false;
  let corruptOwner = false;
  let standing = { actorId: captain, status: "PENDING", version: 1 };
  const history = new Map();
  const ownerCalls = [];
  const dshCalls = [];
  const interestCalls = [];
  let corruptInterest = false;
  const interest = {
    id: 13, name: "Synthetic Captain Interest", phone: "771234567", city: "Sanaa",
    district: "Synthetic District", vehicleType: "MOTORCYCLE", plateRegistered: true,
    phoneType: "SMART", experienced: false, contacted: false, createdAt: "2026-11-23T00:00:00Z",
  };
  const unicodeInterest = { ...interest, id: 12, name: "Synthetic Unicode Candidate", city: "😀".repeat(80) };
  const identity = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    ownerCalls.push(url.pathname);
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Cache-Control", "no-store");
    const send = (status, body) => { response.writeHead(status); response.end(JSON.stringify(body)); };
    if (!identityAvailable) return send(503, { error: "OWNER_UNAVAILABLE" });
    const actorId = request.headers.authorization === `Bearer ${token}` ? operator
      : request.headers.authorization === `Bearer ${replacementToken}` ? replacement : null;
    if (!actorId) return send(401, { error: "UNAUTHORIZED" });
    if (url.pathname === "/v1/sessions/current") {
      return send(200, { actorId, role: "operator", sessionExpiresAt: expiry });
    }
    if (url.pathname.startsWith("/v1/operators/me/permissions/")) {
      const permission = url.pathname.split("/").at(-1);
      return allowed && permission === "operations"
        ? send(200, { actorId, permission })
        : send(403, { error: "FORBIDDEN" });
    }
    return send(404, { error: "NOT_FOUND" });
  });
  const dsh = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Cache-Control", "no-store");
    const send = (status, body) => { response.writeHead(status); response.end(JSON.stringify(body)); };
    if (url.pathname === "/v1/operators/captain-interest") {
      interestCalls.push({ method: request.method, query: Object.fromEntries(url.searchParams), bearer: request.headers.authorization });
      if (!allowed || ![token, replacementToken].some(bearer => request.headers.authorization === `Bearer ${bearer}`)) {
        return send(403, { error: "FORBIDDEN" });
      }
      if (request.method !== "GET") return send(405, { error: "METHOD_NOT_ALLOWED" });
      const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const filtered = [interest, unicodeInterest].filter(row =>
        row.id < before &&
        (!url.searchParams.has("city") || row.city === url.searchParams.get("city")) &&
        (!url.searchParams.has("vehicle") || row.vehicleType === url.searchParams.get("vehicle")) &&
        (!url.searchParams.has("contacted") || String(row.contacted) === url.searchParams.get("contacted")));
      const items = filtered.slice(0, limit);
      return send(200, { items, ...(corruptInterest ? { nextCursor: "13" }
        : filtered.length > limit ? { nextCursor: String(items.at(-1).id) } : {}) });
    }
    dshCalls.push({ method: request.method, route: url.pathname });
    if (![token, replacementToken].some(bearer => request.headers.authorization === `Bearer ${bearer}`) || !allowed) {
      return send(403, { error: "FORBIDDEN" });
    }
    if (url.pathname !== `/v1/operators/captains/${captain}/standing`) {
      return send(404, { error: "NOT_FOUND" });
    }
    if (request.method === "GET") {
      return send(200, corruptOwner ? { ...standing, privateReason: "secret" } : standing);
    }
    if (request.method !== "PATCH") return send(405, { error: "METHOD_NOT_ALLOWED" });
    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += chunk.toString("utf8");
      const change = JSON.parse(raw);
      assert.deepEqual(Object.keys(change).sort(),
        ["status", "expectedVersion", "operationId", "reason"].sort());
      const replay = history.get(change.operationId);
      if (replay) {
        return JSON.stringify(replay.change) === JSON.stringify(change)
          ? send(200, replay.standing)
          : send(409, { error: "IDEMPOTENCY_KEY_REUSED" });
      }
      if (change.expectedVersion !== standing.version) {
        return send(409, { error: "CAPTAIN_STANDING_VERSION_CONFLICT" });
      }
      standing = { actorId: captain, status: change.status, version: standing.version + 1 };
      history.set(change.operationId, { change, standing: { ...standing } });
      if (unknownReply) {
        unknownReply = false;
        return send(503, { error: "OPERATION_RESULT_UNKNOWN" });
      }
      return send(200, standing);
    })().catch(() => send(400, { error: "INVALID_REQUEST" }));
  });
  const identityPort = await listen(identity);
  t.after(() => new Promise((resolve, reject) => {
    identity.close(error => error ? reject(error) : resolve());
    identity.closeAllConnections();
  }));
  const dshPort = await listen(dsh);
  t.after(() => new Promise((resolve, reject) => {
    dsh.close(error => error ? reject(error) : resolve());
    dsh.closeAllConnections();
  }));
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const cookiePrefix = "identity." + Buffer.from("http://127.0.0.1:" + identityPort).toString("hex") + ".";
  const api = `${base}/api/captains/${captain}/standing`;
  const cookie = `${cookiePrefix}bthwani_operator_session=${token}`;
  async function request(url, init = {}) {
    const headers = new Headers(init.headers);
    headers.set("connection", "close");
    const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(7000) });
    // Read the wire body before teardown, including replies tested only for status.
    await response.clone().arrayBuffer();
    return response;
  }
  const call = (url, init = {}) => request(url, {
    ...init, headers: { cookie, "X-BThwani-Operator": operator, ...(init.headers ?? {}) }, cache: "no-store",
  });
  const patch = (payload, headers = {}) => call(api, {
    method: "PATCH",
    headers: { origin: base, "content-type": "application/json", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
  await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", String(port)],
    { cwd: panel, env: { ...env, BTHWANI_ISOLATED_TEST_MODE: "true",
      OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true",
      OPERATOR_PASSKEY_BROWSER_ORIGIN: base,
      OPERATOR_PASSKEY_IDENTITY_ORIGIN: `http://127.0.0.1:${identityPort}`,
      OPERATOR_POLICY_DSH_ORIGIN: `http://127.0.0.1:${dshPort}` } }, `http://127.0.0.1:${port}`, async () => {
    let response = await call(api);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await response.json(), standing);
    assert.equal(dshCalls.length, 1);

    allowed = false;
    response = await call(api);
    assert.equal(response.status, 403, "current operations grant required");
    response = await patch({ invalid: true });
    assert.equal(response.status, 403);
    assert.equal(dshCalls.length, 1, "no owner call when current grant revoked");
    allowed = true;

    const valid = {
      status: "APPROVED", expectedVersion: 1,
      operationId: "captain-review-001", reason: "Synthetic document review",
    };
    const replacementCookie = `${cookiePrefix}bthwani_operator_session=${replacementToken}`;
    response = await call(api, { headers: { cookie: replacementCookie } });
    assert.equal(response.status, 403, "a detail opened by the old operator must not read under another session");
    response = await patch(valid, { cookie: replacementCookie });
    assert.equal(response.status, 403, "an old draft must not mutate under another operations-authorized session");
    response = await request(api, { headers: { cookie } });
    assert.equal(response.status, 403, "detail reads require the page's operator binding");
    assert.equal(dshCalls.length, 1, "no DSH calls from a mismatched or missing operator binding");

    response = await patch(valid, { origin: "http://attacker.invalid" });
    assert.equal(response.status, 403);
    response = await patch({ ...valid, privateActor: "forged" });
    assert.equal(response.status, 400);
    response = await patch({ ...valid, reason: "x".repeat(2500) });
    assert.equal(response.status, 400);
    response = await patch(valid, { "x-actor-id": "operator-forged" });
    assert.equal(response.status, 403);
    assert.equal(dshCalls.length, 1, "rejected mutation never reaches DSH");

    const beforeAmbiguous = dshCalls.length;
    for (const payload of [
      JSON.stringify(valid).replace('"expectedVersion":1', '"expectedVersion":2,"expectedVersion":1'),
      JSON.stringify(valid).replace('"expectedVersion":1', '"expectedVersion":1.00000000000000001'),
      JSON.stringify(valid).replace('"reason":', '"\\u0072eason":"other","reason":'),
    ]) assert.equal((await patch(payload)).status, 400, payload);
    assert.equal(dshCalls.length, beforeAmbiguous, "ambiguous JSON must never reach DSH");

    response = await patch(valid);
    assert.equal(response.status, 200, `owner approval must succeed`);
    assert.equal(response.headers.get("x-bthwani-operator"), operator);
    assert.deepEqual(await response.json(), { actorId: captain, status: "APPROVED", version: 2 });
    assert.equal(history.size, 1);
    response = await call(api);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).version, 2, "independent readback of synthetic DSH state");
    response = await call(api, { headers: { cookie: replacementCookie, "X-BThwani-Operator": replacement } });
    assert.equal(response.status, 200, "the replacement can read through its own actor-bound page");
    assert.equal(response.headers.get("x-bthwani-operator"), replacement);

    response = await patch(valid);
    assert.equal(response.status, 200, "stable replay is idempotent");
    assert.equal(history.size, 1);
    response = await patch({ ...valid, operationId: "captain-review-002" });
    assert.equal(response.status, 409, "stale version cannot overwrite standing");

    corruptOwner = true;
    response = await call(api);
    assert.equal(response.status, 503, "reject unexpected private owner fields");
    corruptOwner = false;

    unknownReply = true;
    response = await patch({ status: "SUSPENDED", expectedVersion: 2,
      operationId: "captain-review-003", reason: "Synthetic safety hold" });
    assert.equal(response.status, 503, "unknown committed outcome must not be reported success");
    assert.equal(standing.status, "SUSPENDED");
    assert.equal(history.size, 2);

    // The candidate-registration document reads the original DSH contract,
    // not a second application HTTP endpoint. Bearer and errors stay server-side.
    const registrations = `${base}/captains/registrations`;
    const document = async (suffix = "", headers = {}) => {
      const reply = await request(registrations + suffix, {
        headers: { cookie, ...headers }, cache: "no-store",
      });
      assert.equal(reply.status, 200);
      assert.match(reply.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(reply.headers.get("referrer-policy"), "no-referrer");
      return reply.text();
    };
    // Root layout, protected layout and the page must consume one current
    // owner verification per document. A later document must verify anew.
    const verifiedDocument = async suffix => {
      const start = ownerCalls.length;
      const html = await document(suffix);
      const calls = ownerCalls.slice(start);
      assert.equal(calls.filter(path => path === "/v1/sessions/current").length, 2,
        "one principal read and one final confirmation per document");
      assert.deepEqual(calls.filter(path => path.startsWith("/v1/operators/me/permissions/")).sort(),
        identityOperatorPermissions.map(permission => `/v1/operators/me/permissions/${permission}`).sort(),
        "every effective permission is verified exactly once per document");
      assert.equal(calls.filter(path => path === `/v1/operators/${operator}/permissions`).length, 1);
      return html;
    };
    let html = await verifiedDocument("?city=Sanaa&vehicle=MOTORCYCLE&contacted=false");
    assert.match(html, /Synthetic Captain Interest/);
    assert.doesNotMatch(html, new RegExp(token));
    assert.deepEqual(interestCalls, [{
      method: "GET", query: { limit: "20", city: "Sanaa", vehicle: "MOTORCYCLE", contacted: "false" },
      bearer: `Bearer ${token}`,
    }]);
    html = await verifiedDocument("?before=14&city=Sanaa");
    assert.match(html, /Synthetic Captain Interest/);
    assert.deepEqual(interestCalls.at(-1).query, { limit: "20", before: "14", city: "Sanaa" });
    html = await document("?city=" + encodeURIComponent(unicodeInterest.city));
    assert.match(html, /Synthetic Unicode Candidate/);
    assert.doesNotMatch(html, /Synthetic Captain Interest/);
    assert.equal(interestCalls.at(-1).query.city, unicodeInterest.city);
    html = await document("?before=13&city=" + encodeURIComponent(unicodeInterest.city));
    assert.match(html, /Synthetic Unicode Candidate/);
    assert.deepEqual(interestCalls.at(-1).query, { limit: "20", before: "13", city: unicodeInterest.city });
    corruptInterest = true;
    html = await document("?city=Sanaa");
    assert.doesNotMatch(html, /Synthetic Captain Interest/);
    corruptInterest = false;
    const interestCount = interestCalls.length;
    for (const query of ["?before=0", "?before=1&before=2", "?actorId=forged", "?contacted=1", "?city=" + encodeURIComponent("😀"), "?city=" + encodeURIComponent("😀".repeat(81))]) {
      html = await document(query);
      assert.doesNotMatch(html, /Synthetic Captain Interest/);
    }
    for (const headers of [{ cookie: "" }, { origin: "http://attacker.invalid" }, { "x-actor-id": "forged" }]) {
      html = await document("", headers);
      assert.doesNotMatch(html, /Synthetic Captain Interest/);
    }
    allowed = false;
    html = await document();
    assert.doesNotMatch(html, /Synthetic Captain Interest/);
    allowed = true;
    assert.equal(interestCalls.length, interestCount, "invalid/denied reads never reach DSH");
    for (const [method, route] of [["GET", "/api/captains/interest"], ["PATCH", "/api/captains/interest/13/contact"]]) {
      const retired = await call(base + route, { method });
      assert.equal(retired.status, 404, "the superseded relay must not exist");
    }
    assert.equal(interestCalls.length, interestCount, "retired API paths must not contact DSH");

    identityAvailable = false;
    const count = dshCalls.length;
    response = await call(api);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: "OWNER_UNAVAILABLE" });
    assert.equal(dshCalls.length, count);
    assert.ok(ownerCalls.includes("/v1/operators/me/permissions/operations"));
  });
});

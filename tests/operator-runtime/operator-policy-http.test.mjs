import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { freePort, operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";

const token = Buffer.alloc(32, 9).toString("base64url");
const otherToken = Buffer.alloc(32, 10).toString("base64url");
const city = "sanaa";
const availabilityPath = "/v1/stores/store-a/availability";


async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

test("Operator city policy flows through real Next BFF, Identity grant and DSH versioned owner", {
  timeout: 70000,
}, async t => {
  const { app: panel, nextCli, mode, env } = operatorInvocation([]);
  const expiry = new Date(Date.now() + 15 * 60000).toISOString();
  const allowed = new Set(["platform_policies"]);
  let identityAvailable = true;
  let dshAvailable = true;
  let badDshReadback = false;
  let loseNextPatchReply = false;
  const ownerCalls = [];
  const dshCalls = [];
  const directoryCalls = [];
  let effectivePolicy = {
    cityId: city, version: 1, maxPauseSeconds: 3600, maxPreparationMinutes: 30,
    changedByActor: "operator-original", changeReason: "Initial synthetic owner baseline",
    updatedAt: new Date().toISOString(),
  };
  const audit = new Map();
  let effectiveDelivery = {cityId:city, version:4, radiusMetres:18000, updatedAt:expiry,
    distanceBands:[{upToMeters:2000,ratePerKmMinor:300},{upToMeters:null,ratePerKmMinor:200}]};
  const deliveryCommands = new Map();
  const fulfillment = new Map(["DIRECT", "MARKETPLACE"].map(relation =>
    [relation, { cityId: city, relation, version: 0, allowedModes: [] }]));
  const fulfillmentCommands = new Map();
  const availabilityCommands = new Map();
  let availabilityVersion = 1;
  let loseNextAvailabilityReply = false;
  let wrongAvailabilityActor = false;
  // These are synthetic HTTP owners, not replacements for the DSH database.
  // Identity and public discovery emit error; private policy endpoints emit code.
  // A malformed conflict must never be mistaken for an authoritative rejection.
  let malformedConflict = false;
  const sendJson = (response, status, body) => {
    response.writeHead(status, {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(JSON.stringify(body));
  };
  const owner = createServer((request, response) => {
    const route = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    ownerCalls.push(route);
    const send = (status, body) => sendJson(response, status, body);
    if (!identityAvailable) return send(503, { error: "OWNER_UNAVAILABLE" });
    const actorId = request.headers.authorization === `Bearer ${token}`
      ? "operator-original"
      : request.headers.authorization === `Bearer ${otherToken}` ? "operator-other" : null;
    if (!actorId) {
      response.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
      return send(401, { error: "UNAUTHORIZED" });
    }
    if (request.method !== "GET") return send(405, { error: "METHOD_NOT_ALLOWED" });
    if (route === "/v1/sessions/current") {
      return send(200, { actorId, role: "operator", sessionExpiresAt: expiry });
    }
    if (route.startsWith("/v1/operators/me/permissions/")) {
      const permission = route.split("/").at(-1);
      return allowed.has(permission)
        ? send(200, { actorId, permission })
        : send(403, { error: "FORBIDDEN" });
    }
    return send(404, { error: "NOT_FOUND" });
  });
  const dsh = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = url.pathname;
    const send = (status, body) => sendJson(response, status, body);
    if (route === "/v1/public/cities") {
      directoryCalls.push({ method: request.method, limit: url.searchParams.get("limit"), authorization: request.headers.authorization });
      return dshAvailable && request.method === "GET"
        ? send(200, { items: [city], revision: 1 })
        : send(503, { error: "OWNER_UNAVAILABLE" });
    }
    dshCalls.push({ route, method: request.method });
    const fail = (status, code) => send(status, { code });
    const conflict = code => malformedConflict ? send(409, { error: code }) : fail(409, code);
    if (!dshAvailable) return fail(503, "OPERATIONAL_POLICY_UNAVAILABLE");
    if (request.headers.authorization !== `Bearer ${token}`) return fail(401, "UNAUTHENTICATED");
    const permission = route === availabilityPath ? "operations" : "platform_policies";
    if (!allowed.has(permission)) return fail(403, "STORE_OPERATION_FORBIDDEN");

    const deliveryPath = `/v1/operators/cities/${city}/delivery-policy`;
    const storePath = `/v1/operators/cities/${city}/store-availability-policy`;
    const fulfillmentRelation = route.startsWith(`/v1/operators/cities/${city}/fulfillment-policy/`)
      ? route.split("/").at(-1) : null;
    if (request.method === "GET") {
      if (fulfillment.has(fulfillmentRelation)) return send(200, fulfillment.get(fulfillmentRelation));
      if (route === deliveryPath) return send(200, effectiveDelivery);
      if (route === storePath) return send(200,
        badDshReadback ? { ...effectivePolicy, cityId: "different-city" } : effectivePolicy);
      return fail(400, "INVALID_OPERATIONAL_CHANGE");
    }

    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += chunk.toString();
      const command = JSON.parse(raw);
      if (route === availabilityPath && request.method === "PATCH") {
        const previous = availabilityCommands.get(command.operationId);
        if (previous) {
          if (JSON.stringify(previous.command) !== JSON.stringify(command)) return conflict("IDEMPOTENCY_KEY_REUSED");
          return send(200, { availability: previous.availability, replay: true });
        }
        if (command.expectedVersion !== availabilityVersion) return conflict("STORE_AVAILABILITY_VERSION_CONFLICT");
        const availability = {
          storeId: "store-a", timezone: "Asia/Aden", weekly: command.weekly,
          preparationMinutes: command.preparationMinutes, version: ++availabilityVersion,
          actingActorId: "operator-original", reason: command.reason,
          ...(command.pausedUntil == null ? {} : { pausedUntil: command.pausedUntil }),
        };
        availabilityCommands.set(command.operationId, { command, availability });
        if (loseNextAvailabilityReply) {
          loseNextAvailabilityReply = false;
          return fail(503, "OPERATION_RESULT_UNKNOWN");
        }
        return send(200, {
          availability: wrongAvailabilityActor ? { ...availability, actingActorId: "operator-other" } : availability,
          replay: false,
        });
      }
      if (route === deliveryPath + "/preview" && request.method === "POST") {
        if (command.expectedVersion !== effectiveDelivery.version) return conflict("OPERATIONAL_POLICY_VERSION_CONFLICT");
        assert.deepEqual(command, {
          expectedVersion: 4, radiusMetres: 20000, distanceMetres: 2001,
          distanceBands: [{ upToMeters: 2000, ratePerKmMinor: 300 }, { upToMeters: null, ratePerKmMinor: 200 }],
        });
        return send(200, {
          cityId: city, version: effectiveDelivery.version, radiusMetres: command.radiusMetres,
          distanceMetres: command.distanceMetres, feeYer: "601", payable: false,
        });
      }
      if (request.method === "PATCH" && fulfillment.has(fulfillmentRelation)) {
        const current = fulfillment.get(fulfillmentRelation);
        const key = JSON.stringify([fulfillmentRelation, command.operationId]);
        const previous = fulfillmentCommands.get(key);
        if (previous) {
          if (JSON.stringify(previous.command) !== JSON.stringify(command)) return conflict("IDEMPOTENCY_KEY_REUSED");
          return send(200, { policy: previous.policy, replay: true });
        }
        if (command.expectedVersion !== current.version) return conflict("OPERATIONAL_POLICY_VERSION_CONFLICT");
        const policy = { ...current, version: current.version + 1, allowedModes: command.allowedModes,
          changedByActor: "operator-original", reason: command.reason, updatedAt: new Date().toISOString() };
        fulfillment.set(fulfillmentRelation, policy);
        fulfillmentCommands.set(key, { command, policy });
        return send(200, { policy, replay: false });
      }
      if (request.method !== "PATCH" || (route !== deliveryPath && route !== storePath)) {
        return fail(400, "INVALID_OPERATIONAL_CHANGE");
      }

      const delivery = route === deliveryPath;
      const commands = delivery ? deliveryCommands : audit;
      const current = delivery ? effectiveDelivery : effectivePolicy;
      assert.deepEqual(Object.keys(command).sort(), (delivery
        ? ["operationId", "expectedVersion", "radiusMetres", "distanceBands", "reason"]
        : ["operationId", "expectedVersion", "maxPauseSeconds", "maxPreparationMinutes", "reason"]).sort());
      const previous = commands.get(command.operationId);
      if (previous) {
        if (JSON.stringify(previous.command) !== JSON.stringify(command)) return conflict("IDEMPOTENCY_KEY_REUSED");
        return send(200, { policy: previous.policy, replay: true });
      }
      if (command.expectedVersion !== current.version) return conflict("OPERATIONAL_POLICY_VERSION_CONFLICT");

      const updatedAt = new Date().toISOString();
      const policy = delivery
        ? { ...effectiveDelivery, version: current.version + 1, radiusMetres: command.radiusMetres,
          distanceBands: command.distanceBands, updatedAt }
        : { ...effectivePolicy, version: current.version + 1, maxPauseSeconds: command.maxPauseSeconds,
          maxPreparationMinutes: command.maxPreparationMinutes, changedByActor: "operator-original",
          changeReason: command.reason, updatedAt };
      if (delivery) effectiveDelivery = policy;
      else effectivePolicy = policy;
      commands.set(command.operationId, { command, policy });
      if (!delivery && loseNextPatchReply) {
        loseNextPatchReply = false;
        return fail(503, "OPERATION_RESULT_UNKNOWN");
      }
      return send(200, { policy, replay: false });
    })().catch(() => fail(400, "INVALID_OPERATIONAL_CHANGE"));
  });
  const ownerPort = await listen(owner);
  t.after(() => new Promise((resolve, reject) => {
    owner.close(error => error ? reject(error) : resolve());
    owner.closeAllConnections();
  }));
  const dshPort = await listen(dsh);
  t.after(() => new Promise((resolve, reject) => {
    dsh.close(error => error ? reject(error) : resolve());
    dsh.closeAllConnections();
  }));
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const cookiePrefix = "identity." + Buffer.from("http://127.0.0.1:" + ownerPort).toString("hex") + ".";
  const api = `${base}/api/policies/cities/${city}`;
  const cookie = `${cookiePrefix}bthwani_operator_session=${token}`;

  async function call(url, init = {}) {
    return fetch(url, {
      ...init, headers: { cookie, "X-BThwani-Operator": "operator-original", ...(init.headers ?? {}) },
      cache: "no-store", signal: AbortSignal.timeout(7000),
    });
  }
  async function patch(body, headers = { origin: base, "content-type": "application/json" }) {
    return call(api, { method: "PATCH", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  }

  await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", String(port)],
    { cwd: panel, env: { ...env, BTHWANI_ISOLATED_TEST_MODE: "true",
      OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true",
      OPERATOR_PASSKEY_BROWSER_ORIGIN: base,
      OPERATOR_PASSKEY_IDENTITY_ORIGIN: `http://127.0.0.1:${ownerPort}`,
      OPERATOR_POLICY_DSH_ORIGIN: `http://127.0.0.1:${dshPort}` } }, "http://127.0.0.1:" + port, async () => {

    const dashboard = await call(`${base}/workspace`);
    assert.equal(dashboard.status, 200);
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /مرحبًا بك في لوحة تحكم بثواني/);
    const dashboardMain = dashboardHtml.match(/<main\b[^>]*aria-labelledby="operator-home-title"[^>]*>[\s\S]*?<\/main>/u)?.[0] ?? "";
    assert.match(dashboardHtml, /href="\/policies"/);
    assert.doesNotMatch(dashboardHtml, /href="\/(?:finance|operations)"|أقسام بانتظار ربط الخدمة/);

    const home = await call(`${base}/policies`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /id="city-availability-policy"/, "real Operator policy editor must replace the placeholder");
    assert.match(html, /<button\b[^>]*type="submit"[^>]*>\s*<span>قراءة سياسات المدينة الحالية<\/span>/u);
    assert.match(html, /اختيار المدينة/);
    assert.deepEqual(directoryCalls, [{ method: "GET", limit: "50", authorization: undefined }]);
    assert.doesNotMatch(html, /تعذر تحميل المدن من الخدمة المالكة/);
    assert.doesNotMatch(html, /البيانات والإجراءات غير مفعّلة/);
    assert.match(html, /href="\/policies"/);

    assert.match(html, /aria-label="تبويبات الوظائف"/);
    assert.ok(html.includes('href="/policies/stage-sla"'));
    assert.ok(!html.includes('href="/finance"'));

    const stageSla = await call(`${base}/policies/stage-sla`);
    assert.equal(stageSla.status, 200);
    const stageHtml = await stageSla.text();
    assert.match(stageHtml, /البيانات والإجراءات غير مفعّلة/);
    assert.doesNotMatch(stageHtml, /لم تُثبت صلاحية الوصول|تعذّر تحميل البيانات|إعادة المحاولة/);
    assert.match(stageHtml, /العودة إلى مساحة العمل/);
    assert.doesNotMatch(stageHtml, /id="city-availability-policy"/);

    let res = await call(api);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal((await res.json()).version, 1);
    assert.equal(dshCalls.length, 1);

    allowed.clear();
    res = await call(api);
    assert.equal(res.status, 403, "a valid Operator role without current grant cannot read policy");
    assert.equal(dshCalls.length, 1, "no upstream DSH call if Identity denies scope");
    res = await patch({ operationId: "grantless-01" });
    assert.equal(res.status, 403);
    assert.equal(dshCalls.length, 1);
    allowed.add("platform_policies");

    res = await call(`${base}/api/policies/cities/INVALID`);
    assert.equal(res.status, 400);
    res = await patch({ invalid: "payload" });
    assert.equal(res.status, 400);
    res = await patch({ operationId: "valid-op-001", expectedVersion: 1,
      maxPauseSeconds: 1000, maxPreparationMinutes: 20, reason: "Reviewed synthetic limit" },
    { origin: "http://attacker.invalid", "content-type": "application/json" });
    assert.equal(res.status, 400, "cross-origin mutation must be rejected");
    res = await patch({ operationId: "valid-op-001", expectedVersion: 1,
      maxPauseSeconds: 1000, maxPreparationMinutes: 20, reason: "Reviewed synthetic limit" },
    { origin: base, "content-type": "application/json", "x-actor-id": "other-operator" });
    assert.equal(res.status, 400, "actor spoofing must be rejected");
    assert.equal(dshCalls.length, 1, "invalid BFF mutations cannot reach DSH");

    const change = {
      operationId: "city-policy-001", expectedVersion: 1,
      maxPauseSeconds: 900, maxPreparationMinutes: 25,
      reason: "Synthetic operational review of city limits",
    };
    const beforeSwitch = dshCalls.length;
    const switchedCookie = `${cookiePrefix}bthwani_operator_session=${otherToken}`;
    res = await call(api, { headers: { cookie: switchedCookie } });
    assert.equal(res.status, 403, "account switch must fail closed for a pending read");
    res = await patch(change, {
      cookie: switchedCookie, origin: base, "content-type": "application/json",
    });
    assert.equal(res.status, 403, "a valid grant in another account must not authorize an old tab");
    assert.equal(dshCalls.length, beforeSwitch, "stale tabs must never reach the DSH owner");
    assert.equal(audit.size, 0);

    for (const payload of [
      JSON.stringify(change).replace('"expectedVersion":1', '"expectedVersion":1.00000000000000001'),
      JSON.stringify(change).replace('"expectedVersion":1', '"expectedVersion":2,"expectedVersion":1'),
    ]) assert.equal((await patch(payload)).status, 400, payload);
    assert.equal(dshCalls.length, beforeSwitch, "ambiguous JSON must not reach DSH");

    res = await patch(change);
    assert.equal(res.status, 200, `expected owner mutation`);
    let result = await res.json();
    assert.equal(result.policy.version, 2);
    assert.equal(result.policy.maxPauseSeconds, 900);
    assert.equal(result.replay, false);
    assert.equal(audit.size, 1, "one immutable owner command recorded");
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token), "never echo browser session bearer");

    res = await call(api);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).version, 2, "independent DSH readback sees committed change");

    res = await patch(change);
    assert.equal(res.status, 200);
    result = await res.json();
    assert.equal(result.replay, true);
    assert.equal(result.policy.version, 2);
    assert.equal(audit.size, 1, "idempotent replay must not append history");

    malformedConflict = true;
    res = await patch({ ...change, maxPauseSeconds: 901 });
    assert.equal(res.status, 503, "unverified conflict is an unknown mutation outcome");
    assert.equal(audit.size, 1);
    malformedConflict = false;
    res = await patch({ ...change, maxPauseSeconds: 901 });
    assert.equal(res.status, 409, "reusing a key for different data is forbidden");
    assert.deepEqual(await res.json(), { code: "VERSION_CONFLICT" });
    res = await patch({ ...change, operationId: "city-policy-002" });
    assert.equal(res.status, 409, "stale version cannot overwrite current owner version");

    loseNextPatchReply = true;
    const uncertain = {
      ...change, expectedVersion: 2, operationId: "city-policy-003",
      maxPauseSeconds: 600,
    };
    res = await patch(uncertain);
    assert.equal(res.status, 503, "committed-but-unknown outcome must not be claimed as success");
    assert.equal(effectivePolicy.version, 3, "synthetic owner wrote despite lost confirmation");
    res = await patch(uncertain);
    assert.equal(res.status, 200, "same operation is safe to reconcile");
    result = await res.json();
    assert.equal(result.replay, true);
    assert.equal(result.policy.version, 3);
    assert.equal(audit.size, 2, "unknown-reply replay must not duplicate owner write");

    badDshReadback = true;
    res = await call(api);
    assert.equal(res.status, 503, "inconsistent owner city must fail closed");
    badDshReadback = false;

    dshAvailable = false;
    res = await call(api);
    assert.equal(res.status, 503);
    res = await patch({ ...change, operationId: "city-policy-004", expectedVersion: 3 });
    assert.equal(res.status, 503, "owner outage must not be returned as a successful mutation");
    dshAvailable = true;

    // An unavailable owner is not a confirmed session rejection. Every
    // protected policy/operations route must retain the distinction and stop
    // before DSH, including writes whose earlier result may be unknown.
    const registration = api + "/store-registration/DIRECT";
    const availability = base + "/api/operations/stores/store-a/availability";
    const protectedCalls = [
      [api, {}],
      [api, { method: "PATCH", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(change) }],
      [api, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: "{}" }],
      [registration, {}],
      [registration, { method: "PATCH", headers: { origin: base, "content-type": "application/json" }, body: "{}" }],
      [availability, { method: "PATCH", headers: { origin: base, "content-type": "application/json" }, body: "{}" }],
    ];
    const dshBefore = dshCalls.length;
    identityAvailable = false;
    for (const [url, init] of protectedCalls) {
      res = await call(url, init);
      assert.equal(res.status, 503, `Identity outage must remain unavailable: ${init.method ?? "GET"} ${url}`);
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(res.headers.get("set-cookie"), null);
    }
    identityAvailable = true;
    for (const [url, init] of protectedCalls) {
      res = await call(url, { ...init, headers: { ...init.headers, cookie: `${cookiePrefix}bthwani_operator_session=${Buffer.alloc(32, 11).toString("base64url")}` } });
      assert.equal(res.status, 401, "confirmed invalid session remains unauthorized");
    }
    assert.equal(dshCalls.length, dshBefore, "unavailable and denied sessions never reach DSH");

    // The browser boundary must not invent a second DSH command schema.
    const storeChange = {
      operationId: "store-availability-001", expectedVersion: 1,
      weekly: [{ weekday: 1, opens: 540, closes: 720 }],
      preparationMinutes: 15, reason: "Reviewed synthetic availability",
    };
    const changeAvailability = (body, headers = {}) => call(availability, {
      method: "PATCH", headers: { origin: base, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const beforeAvailability = dshCalls.length;
    assert.equal((await changeAvailability(storeChange)).status, 403, "policy grant is not operations grant");
    allowed.delete("platform_policies");
    allowed.add("operations");
    assert.equal((await changeAvailability(storeChange, { cookie: switchedCookie })).status, 403);
    assert.equal((await changeAvailability(storeChange, { origin: "http://attacker.invalid" })).status, 403);
    assert.equal((await changeAvailability(storeChange, { authorization: "Bearer untrusted" })).status, 403);
    const { weekly: _weekly, ...missingWeekly } = storeChange;
    for (const invalid of [
      missingWeekly, { ...storeChange, pausedUntil: "not-a-date" },
      { ...storeChange, actorId: "operator-other" },
      JSON.stringify(storeChange).replace('"expectedVersion":1', '"expectedVersion":2,"expectedVersion":1'),
    ]) {
      assert.equal((await changeAvailability(invalid)).status, 400);
    }
    assert.equal(dshCalls.length, beforeAvailability, "invalid or unauthorized requests never reach DSH");

    res = await changeAvailability(storeChange);
    assert.equal(res.status, 204, "DSH permits omission of pausedUntil");
    assert.equal(await res.text(), "");
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.deepEqual(availabilityCommands.get(storeChange.operationId)?.command, storeChange);
    assert.equal(availabilityVersion, 2);

    const clearPause = { ...storeChange, operationId: "store-availability-002", expectedVersion: 2, pausedUntil: null };
    loseNextAvailabilityReply = true;
    assert.equal((await changeAvailability(clearPause)).status, 503);
    assert.equal(availabilityVersion, 3, "synthetic owner committed despite unknown receipt");
    assert.equal((await changeAvailability(clearPause)).status, 204, "reconcile the same operation");
    assert.equal(availabilityVersion, 3);
    assert.equal((await changeAvailability({ ...clearPause, reason: "Different command" })).status, 409);
    assert.equal(availabilityCommands.size, 2);

    const wrongReceipt = { ...storeChange, operationId: "store-availability-003", expectedVersion: 3 };
    wrongAvailabilityActor = true;
    assert.equal((await changeAvailability(wrongReceipt)).status, 503, "foreign actor receipt cannot confirm success");
    wrongAvailabilityActor = false;
    assert.equal((await changeAvailability(wrongReceipt)).status, 204);
    assert.equal(availabilityVersion, 4);
    assert.equal(availabilityCommands.size, 3);
    allowed.delete("operations");
    allowed.add("platform_policies");

    const proposal = {expectedVersion:4,radiusMetres:20000,distanceMetres:2001,
      distanceBands:[{upToMeters:2000,ratePerKmMinor:300},{upToMeters:null,ratePerKmMinor:200}]};
    const preview = (body, headers = {origin:base,"content-type":"application/json"}) =>
      call(api,{method:"POST",headers,body:JSON.stringify(body)});
    res = await call(api+"?delivery=1");
    assert.equal(res.status,200);
    assert.deepEqual((await res.json()).distanceBands,proposal.distanceBands);
    res = await preview(proposal);
    assert.equal(res.status,200);
    assert.deepEqual(await res.json(),{cityId:city,version:4,radiusMetres:20000,distanceMetres:2001,feeYer:"601",payable:false});
    res = await preview({...proposal,expectedVersion:3});
    assert.equal(res.status,409);
    const beforeInvalidPreview = dshCalls.length;
    assert.equal((await preview({...proposal,distanceMetres:20001})).status,400);
    assert.equal((await preview(proposal,{origin:"http://attacker.invalid","content-type":"application/json"})).status,400);
    allowed.clear();
    assert.equal((await preview(proposal)).status,403);
    allowed.add("platform_policies");
    assert.equal(dshCalls.length,beforeInvalidPreview);
    const deliveryChange={operationId:"delivery-policy-001",expectedVersion:4,radiusMetres:20000,
      distanceBands:proposal.distanceBands,reason:"Reviewed synthetic proposal"};
    const saveDelivery=(body,headers={origin:base,"content-type":"application/json"}) =>
      call(api+"?delivery=1",{method:"PATCH",headers,body:JSON.stringify(body)});
    const beforeInvalidSave=dshCalls.length;
    assert.equal((await saveDelivery({...deliveryChange,reason:""})).status,400);
    assert.equal((await saveDelivery(deliveryChange,{origin:"http://attacker.invalid","content-type":"application/json"})).status,400);
    allowed.clear();
    assert.equal((await saveDelivery(deliveryChange)).status,403);
    allowed.add("platform_policies");
    assert.equal(dshCalls.length,beforeInvalidSave);
    res=await saveDelivery(deliveryChange);
    assert.equal(res.status,200);
    const savedDelivery=await res.json();
    assert.equal(savedDelivery.policy.version,5);
    assert.equal(savedDelivery.replay,false);
    res=await call(api+"?delivery=1");
    assert.deepEqual(await res.json(),savedDelivery.policy);
    res=await saveDelivery(deliveryChange);
    assert.equal((await res.json()).replay,true);
    malformedConflict = true;
    assert.equal((await saveDelivery({ ...deliveryChange, radiusMetres: 21000 })).status, 503);
    malformedConflict = false;
    const deliveryConflict = await saveDelivery({ ...deliveryChange, radiusMetres: 21000 });
    assert.equal(deliveryConflict.status, 409);
    assert.deepEqual(await deliveryConflict.json(), { code: "VERSION_CONFLICT" });
    assert.equal(deliveryCommands.size,1);
    assert.equal(effectivePolicy.version, 3);
    assert.equal(audit.size, 2);
    const directUrl = api + "?fulfillment=DIRECT";
    const marketUrl = api + "?fulfillment=MARKETPLACE";
    const fulfillmentChange = { operationId: "fulfillment-policy-001", expectedVersion: 0,
      allowedModes: ["CUSTOMER_PICKUP"], reason: "Synthetic fulfillment ceiling" };
    const saveFulfillment = (body, headers = { origin: base, "content-type": "application/json" }) =>
      call(directUrl, { method: "PATCH", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    res = await call(directUrl);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { cityId: city, relation: "DIRECT", version: 0, allowedModes: [] });
    const beforeFulfillment = dshCalls.length;
    assert.equal((await call(directUrl + "&fulfillment=MARKETPLACE")).status, 400);
    assert.equal((await saveFulfillment({...fulfillmentChange, allowedModes: ["UNKNOWN"]})).status, 400);
    assert.equal((await saveFulfillment(JSON.stringify(fulfillmentChange).replace('"expectedVersion":0', '"expectedVersion":1,"expectedVersion":0'))).status, 400);
    assert.equal((await saveFulfillment(fulfillmentChange, { origin: "http://attacker.invalid", "content-type": "application/json" })).status, 400);
    assert.equal((await saveFulfillment(fulfillmentChange, { origin: base, "content-type": "application/json", cookie: switchedCookie })).status, 403);
    allowed.clear();
    assert.equal((await call(directUrl)).status, 403);
    assert.equal((await saveFulfillment(fulfillmentChange)).status, 403);
    allowed.add("platform_policies");
    assert.equal(dshCalls.length, beforeFulfillment);
    res = await saveFulfillment(JSON.stringify(fulfillmentChange, null, 2));
    assert.equal(res.status, 200);
    const savedFulfillment = await res.json();
    assert.equal(savedFulfillment.policy.version, 1);
    assert.equal(savedFulfillment.replay, false);
    res = await call(directUrl);
    assert.deepEqual(await res.json(), savedFulfillment.policy);
    res = await call(marketUrl);
    assert.deepEqual(await res.json(), { cityId: city, relation: "MARKETPLACE", version: 0, allowedModes: [] });
    res = await saveFulfillment(fulfillmentChange);
    assert.equal((await res.json()).replay, true);
    assert.equal((await saveFulfillment({ ...fulfillmentChange, allowedModes: [] })).status, 409);
    assert.equal(fulfillmentCommands.size, 1);
    assert.ok(ownerCalls.includes("/v1/operators/me/permissions/platform_policies"));
  });
});

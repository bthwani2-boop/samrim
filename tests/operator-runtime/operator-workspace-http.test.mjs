import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { freePort, operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";

const token = Buffer.alloc(32, 7).toString("base64url");


test("production Operator UI rechecks isolated Identity grants on every document request", {
  timeout: 60000,
}, async t => {
  const { app: panel, nextCli, mode, env } = operatorInvocation([]);
  const allowed = new Set(["operations"]);
  const expiry = new Date(Date.now() + 15 * 60_000).toISOString();
  let role = "operator";
  let ownerAvailable = true;
  let originalReviewStatus = 403;
  let actorMismatch = false;
  let revoked = false;
  let revokeCalls = 0;
  let revokeReply = "normal";
  let optionsCalls = 0;
  let authenticationCalls = 0;
  let refreshCalls = 0;
  let malformedRefreshRejection = false;
  const refreshToken = Buffer.alloc(32, 8).toString("base64url");
  const nextRefreshToken = Buffer.alloc(32, 9).toString("base64url");
  const ceremonyId = Buffer.alloc(32, 11).toString("base64url");
  const challenge = Buffer.alloc(32, 12).toString("base64url");
  let dshAvailable = true;
  let verticalPageIncomplete = false;
  let verticalRevision = 3;
  const publicReads = [];
  const categoryReads = [];
  const verticalWrites = [];
  let verticalReplyLost = false;
  const verticalReceipts = new Map();
  const verticalItems = [{id:"grocery",active:true,version:1},...Array.from({length:19},(_,i)=>({id:"unpublished-"+String(i).padStart(2,"0"),active:true,version:1})),{id:"z-inactive",active:false,version:1}];
  const categoryWrites = [];
  let categoryReplyLost = false;
  const categoryItems = Array.from({ length: 21 }, (_, index) => ({
    id: `category-${String(index + 1).padStart(2, "0")}`, verticalId: "grocery", parentId: index ? "category-01" : null,
    name: `تصنيف الاختبار ${index + 1}`, active: index !== 20, version: 1,
  }));
  const categoryReceipts = new Map();
  let lastPublicStoreQuery = null;
  const calls = [];

  // The DSH fixture represents twelve published Marketplace Stores in the
  // same city. The ten-store overview page cannot stand in for that total.
  const marketStores = Array.from({ length: 12 }, (_, index) => ({
    id: index === 0 ? "market-sanaa" : "market-sanaa-" + String(index + 1),
    name: index === 0 ? "متجر الاختبار المنشور" : "متجر اختبار " + String(index + 1),
    cityId: "sanaa",
    verticalId: index < 8 ? "grocery" : "pharmacy",
    orderabilityStatus: index < 6 ? "OPEN_FOR_ORDERS" :
      index < 10 ? "PAUSED" : "CLOSED_BY_SCHEDULE",
    orderingAvailable: false,
  }));
  const marketVerticals = [
    { id: "grocery", storeCount: 8 },
    { id: "pharmacy", storeCount: 4 },
  ];

  function publicMarketResponse(route, requestUrl, send) {
    publicReads.push(route);
    if (!dshAvailable) return send(503, { error: "OWNER_UNAVAILABLE" });
    if (route === "/v1/public/cities") {
      return send(200, { items: ["sanaa"], revision: 3 });
    }
    if (route === "/v1/public/stores/market-sanaa") {
      return send(200, marketStores[0]);
    }
    if (route === "/v1/public/stores/market-sanaa/offers") {
      if (requestUrl.searchParams.get("q") !== "دقيق" || requestUrl.searchParams.get("limit") !== "20") {
        return send(400, { error: "INVALID_REQUEST" });
      }
      return send(200, { items: [{
        id: "offer-flour", storeId: "market-sanaa", variantId: "flour-sack",
        name: "دقيق الاختبار", priceYer: 1350, available: true,
      }], revision: 3 });
    }
    if (requestUrl.searchParams.get("city_id") !== "sanaa") {
      return send(400, { error: "INVALID_CITY" });
    }
    if (route === "/v1/public/offers") {
      const q = requestUrl.searchParams;
      assert.equal(q.get("q"), "دقيق");
      assert.equal(q.get("vertical_id"), "grocery");
      assert.equal(q.get("limit"), "20");
      const cursor = q.get("cursor");
      if (cursor && cursor !== "market-offers-next") return send(409, { error: "STALE_CURSOR" });
      const stores = cursor ? marketStores.slice(1, 2) : Array.from({ length: 20 }, (_, index) => ({ ...marketStores[0], offerIndex: index }));
      return send(200, { revision: 3, items: stores.map(store => ({
        storeName: store.name, cityId: store.cityId, verticalId: store.verticalId,
        offer: { id: "offer-" + store.id + (store.offerIndex === undefined ? "" : "-" + store.offerIndex), storeId: store.id, variantId: "flour-sack", name: "دقيق السوق", priceYer: 1350, available: true },
      })), ...(!cursor ? { nextCursor: "market-offers-next" } : {}) });
    }
    if (route === "/v1/public/stores") {
      const limit = Number(requestUrl.searchParams.get("limit") ?? "20");
      const cursor = requestUrl.searchParams.get("cursor");
      const start = cursor === "fixture-market-next" ? 10 : 0;
      if (cursor && cursor !== "fixture-market-next") return send(400, { error: "INVALID_CURSOR" });
      lastPublicStoreQuery = requestUrl.searchParams.get("q");
      const matches = marketStores.filter(store => !lastPublicStoreQuery || store.name.includes(lastPublicStoreQuery));
      const items = matches.slice(start, start + limit);
      return send(200, {
        items, revision: 3,
        ...(start + items.length < matches.length ? { nextCursor: "fixture-market-next" } : {}),
      });
    }
    if (route === "/v1/public/verticals") {
      const cursor = requestUrl.searchParams.get("cursor");
      if (cursor === "fixture-vertical-next" && verticalPageIncomplete) {
        return send(200, { items: marketVerticals.slice(1), revision: verticalRevision });
      }
      if (cursor) return send(400, { error: "INVALID_CURSOR" });
      return send(200, {
        items: verticalPageIncomplete
          ? [marketVerticals[0], ...Array.from(
            { length: Number(requestUrl.searchParams.get("limit") ?? "20") - 1 },
            (_, index) => ({ id: `grocery-extra-${String(index + 1).padStart(2, "0")}`, storeCount: 1 }),
          )]
          : marketVerticals,
        revision: verticalRevision,
        ...(verticalPageIncomplete ? { nextCursor: "fixture-vertical-next" } : {}),
      });
    }
    return send(404, { error: "NOT_FOUND" });
  }

  // The loopback fixture serves two distinct owner contracts. Only the
  // explicit fault-injection case emits an invalid Identity error envelope.
  const owner = createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = requestUrl.pathname;
    calls.push(route);
    const send = (status, data) => {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(JSON.stringify(data));
    };
    const unauthorized = () => {
      response.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
      return send(401, { error: "UNAUTHORIZED" });
    };
    if (route.startsWith("/v1/public/")) {
      if (request.method !== "GET") return send(405, { error: "METHOD_NOT_ALLOWED" });
      return publicMarketResponse(route, requestUrl, send);
    }
    if (!ownerAvailable) return send(503, { error: "OWNER_UNAVAILABLE" });

    if (route === "/v1/operators/passkey/authentication/options" && request.method === "POST") {
      optionsCalls++;
      return send(200, {
        ceremonyId,
        options: { publicKey: { challenge, rpId: "localhost", userVerification: "required" } },
      });
    }
    if (route === "/v1/operators/passkey/authentication" && request.method === "POST") {
      authenticationCalls++;
      void (async () => {
        let raw = "";
        for await (const chunk of request) raw += chunk.toString();
        const supplied = JSON.parse(raw);
        if (supplied.ceremonyId !== ceremonyId || supplied.credential?.type !== "public-key") {
          return send(401, { error: "UNAUTHORIZED" });
        }
        return send(200, { accessToken: token, sessionExpiresAt: expiry });
      })().catch(() => send(400, { error: "INVALID_REQUEST" }));
      return;
    }
    if (route === "/v1/sessions/refresh" && request.method === "POST") {
      refreshCalls++;
      if (request.headers.authorization !== `Bearer ${refreshToken}`) {
        if (malformedRefreshRejection) return send(401, { code: "UNAUTHORIZED" });
        return unauthorized();
      }
      return send(200, {
        accessToken: token, sessionExpiresAt: expiry,
        refreshToken: nextRefreshToken, refreshExpiresAt: new Date(Date.now() + 86400000).toISOString(),
      });
    }

    if (request.headers.authorization !== `Bearer ${token}` || revoked) return unauthorized();
    if (route === "/v1/operators/verticals" && request.method === "GET") {
      if (!allowed.has("catalog")) return send(403, { code: "STORE_OPERATION_FORBIDDEN" });
      if (!dshAvailable) return send(503, { code: "STORE_OWNER_UNAVAILABLE" });
      const remaining = verticalItems.filter(item=>item.id>(requestUrl.searchParams.get("after")??""));
      const items=remaining.slice(0,20);
      return send(200,{actorId:"operator-synthetic",items,...(remaining.length>20?{nextCursor:items.at(-1).id}:{})});
    }
    if (route === "/v1/operators/verticals/grocery" && request.method === "PUT") {
      if (!allowed.has("catalog")) return send(403,{code:"STORE_OPERATION_FORBIDDEN"});
      void (async () => {
        let raw = "";
        for await (const chunk of request) raw += chunk.toString();
        const command = JSON.parse(raw);
        verticalWrites.push(command);
        const prior = verticalReceipts.get(command.operationId);
        if (prior) {
          if (JSON.stringify(prior.command) !== JSON.stringify(command)) return send(409,{code:"IDEMPOTENCY_KEY_REUSED"});
          return send(200,{...prior.receipt,replay:true});
        }
        if (verticalItems[0].version !== command.expectedVersion) return send(409,{code:"CATALOG_VERTICAL_CONFLICT"});
        verticalItems[0] = {...verticalItems[0],active:command.active,version:command.expectedVersion+1};
        const receipt = {actorId:"operator-synthetic",operationId:command.operationId,vertical:verticalItems[0],replay:false};
        verticalReceipts.set(command.operationId,{command,receipt});
        if (verticalReplyLost) return response.destroy();
        return send(200,receipt);
      })().catch(()=>send(400,{code:"INVALID_OPERATIONAL_CHANGE"}));
      return;
    }
    if (route === "/v1/operators/verticals/grocery/categories" && request.method === "GET") {
      categoryReads.push(requestUrl.search);
      if (!allowed.has("catalog")) return send(403, { code: "STORE_OPERATION_FORBIDDEN" });
      if (!dshAvailable) return send(503, { code: "STORE_OWNER_UNAVAILABLE" });
      const after = requestUrl.searchParams.get("after") ?? "";
      const items = categoryItems.filter(item => item.id > after).slice(0, 20);
      return send(200, { actorId: "operator-synthetic", verticalId: "grocery", items,
        ...(categoryItems.some(item => item.id > (items.at(-1)?.id ?? after)) ? { nextCursor: items.at(-1).id } : {}) });
    }
    if (route === "/v1/operators/verticals/grocery/categories/category-01" && request.method === "PUT") {
      if (!allowed.has("catalog")) return send(403, { code: "STORE_OPERATION_FORBIDDEN" });
      void (async () => {
        let raw = "";
        for await (const chunk of request) raw += chunk.toString();
        const command = JSON.parse(raw);
        categoryWrites.push(command);
        const prior = categoryReceipts.get(command.operationId);
        if (prior) {
          if (JSON.stringify(prior.command) !== JSON.stringify(command)) return send(409, { code: "IDEMPOTENCY_KEY_REUSED" });
          return send(200, { ...prior.receipt, replay: true });
        }
        if (categoryItems[0].version !== command.expectedVersion) return send(409, { code: "CATALOG_CATEGORY_CONFLICT" });
        categoryItems[0] = { ...categoryItems[0], name: command.name, active: command.active, version: command.expectedVersion + 1 };
        const receipt = { actorId: "operator-synthetic", operationId: command.operationId, category: categoryItems[0], replay: false };
        categoryReceipts.set(command.operationId, { command, receipt });
        if (categoryReplyLost) return response.destroy();
        return send(200, receipt);
      })().catch(() => send(400, { code: "INVALID_OPERATIONAL_CHANGE" }));
      return;
    }
    if (route === "/v1/sessions/persistent" && request.method === "POST") {
      return send(201, { refreshToken, refreshExpiresAt: new Date(Date.now() + 3600000).toISOString() });
    }
    if (route === "/v1/sessions/current") {
      if (request.method === "DELETE") {
        if (revokeReply === "malformed-401") return send(401, { code: "UNAUTHORIZED" });
        if (revokeReply === "malformed-204") {
          response.writeHead(204);
          return response.end();
        }
        revokeCalls++;
        revoked = true;
        response.writeHead(204, { "Cache-Control": "no-store" });
        return response.end();
      }
      if (request.method !== "GET") return send(405, { error: "METHOD_NOT_ALLOWED" });
      return send(200, { actorId: "operator-synthetic", role, sessionExpiresAt: expiry });
    }
    const prefix = "/v1/operators/me/permissions/";
    if (route.startsWith(prefix) && request.method === "GET") {
      const permission = route.slice(prefix.length);
      return allowed.has(permission)
        ? send(200, { actorId: actorMismatch ? "other-actor" : "operator-synthetic", permission })
        : send(403, { error: "FORBIDDEN" });
    }
    if (route === "/v1/operators/operator-synthetic/permissions" && request.method === "GET") {
      // Synthetic authority decisions; never use the real original account.
      if (originalReviewStatus === 200) return send(200, { targetActorId: "operator-synthetic", permissions: [
        { permission: "operations", state: "ACTIVE", version: 1 },
      ] });
      if (originalReviewStatus === 401) return unauthorized();
      if (originalReviewStatus === 404) return send(404, { error: "NOT_FOUND" });
      if (originalReviewStatus === 503) return send(503, { error: "OWNER_UNAVAILABLE" });
      return send(403, { error: "FORBIDDEN" });
    }
    return send(404, { error: "NOT_FOUND" });
  });
  await new Promise((resolve, reject) => {
    owner.once("error", reject);
    owner.listen(0, "127.0.0.1", resolve);
  });
  const ownerPort = owner.address().port;
  t.after(() => new Promise((resolve, reject) => {
    owner.close(error => error ? reject(error) : resolve());
    owner.closeAllConnections();
  }));
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const cookiePrefix = "identity." + Buffer.from("http://127.0.0.1:" + ownerPort).toString("hex") + ".";

  await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", String(port)],
    { cwd: panel, env: { ...env, BTHWANI_ISOLATED_TEST_MODE: "true",
      OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true",
      OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP_BFF: "true",
      OPERATOR_PASSKEY_BROWSER_ORIGIN: base,
      OPERATOR_PASSKEY_IDENTITY_ORIGIN: `http://127.0.0.1:${ownerPort}`,
      OPERATOR_POLICY_DSH_ORIGIN: `http://127.0.0.1:${ownerPort}` } }, "http://127.0.0.1:" + port, async () => {

    const guestEntry = await fetch(`${base}/`, { signal: AbortSignal.timeout(7000) });
    assert.equal(guestEntry.status, 200);
    const guestHtml = await guestEntry.text();
    assert.match(guestHtml, /تسجيل الدخول بمفتاح المرور/);
    assert.doesNotMatch(guestHtml, /operator-sections-title|aria-label="التنقل الرئيسي"/,
      "the standalone sign-in page must not expose workspace navigation");
    assert.doesNotMatch(guestHtml, /id="operator-bootstrap-proof"/,
      "a bootstrap opt-in cannot permit enrollment at an unapproved origin");
    const foreignScope = "identity." + Buffer.from("http://127.0.0.1:3201").toString("hex") + ".";
    const retired = { cookie: foreignScope + "bthwani_operator_refresh=" + refreshToken +
      "; bthwani_operator_session=" + token };
    const foreignEntry = await fetch(base + "/api/auth/session", { headers: retired });
    assert.equal(foreignEntry.status, 401);
    assert.equal(foreignEntry.headers.get("set-cookie"), null);
    assert.equal(refreshCalls, 0, "another environment's refresh cannot dispatch to the selected owner");

    const retained = { cookie: `${cookiePrefix}bthwani_operator_refresh=${refreshToken}` };
    const recoveryEntry = await fetch(`${base}/`, { headers: retained, signal: AbortSignal.timeout(7000) });
    assert.equal(recoveryEntry.status, 200);
    const recoveryHtml = await recoveryEntry.text();
    assert.match(recoveryHtml, /id="operator-session-restore"/);
    assert.doesNotMatch(recoveryHtml, /id="operator-passkey-sign-in"|aria-label="التنقل الرئيسي"/);
    assert.equal(refreshCalls, 0, "document rendering must not rotate a credential");
    ownerAvailable = false;
    const unavailableRecovery = await fetch(`${base}/api/auth/session`, { headers: retained });
    assert.equal(unavailableRecovery.status, 503);
    assert.equal(unavailableRecovery.headers.get("set-cookie"), null);
    ownerAvailable = true;
    const recoveredSession = await fetch(`${base}/api/auth/session`, { headers: retained });
    assert.equal(recoveredSession.status, 200);
    assert.equal(refreshCalls, 1);
    const recoveredBody = await recoveredSession.json();
    assert.equal(recoveredBody.role, "operator");
    assert.equal(recoveredBody.actorId, "operator-synthetic");
    assert.equal(recoveredBody.originalOperator, false);
    assert.doesNotMatch(JSON.stringify(recoveredBody), new RegExp(nextRefreshToken));
    const recoveredCookies = recoveredSession.headers.getSetCookie();
    assert.ok(recoveredCookies.some(value => value.startsWith(`${cookiePrefix}bthwani_operator_refresh=${nextRefreshToken};`) && /httponly/i.test(value)));
    assert.ok(recoveredCookies.some(value => value.startsWith(`${cookiePrefix}bthwani_operator_session=${token};`) && /httponly/i.test(value)));
    const invalidRefresh = { cookie: `${cookiePrefix}bthwani_operator_refresh=${Buffer.alloc(32, 10).toString("base64url")}` };
    malformedRefreshRejection = true;
    const uncertainRecovery = await fetch(`${base}/api/auth/session`, { headers: invalidRefresh });
    assert.equal(uncertainRecovery.status, 503, "malformed rejection cannot prove credential invalidity");
    assert.equal(uncertainRecovery.headers.get("set-cookie"), null, "unknown outcome must not discard retained cookies");
    malformedRefreshRejection = false;
    const rejectedRecovery = await fetch(`${base}/api/auth/session`, { headers: invalidRefresh });
    assert.equal(rejectedRecovery.status, 401);
    assert.match(rejectedRecovery.headers.get("set-cookie") ?? "", /bthwani_operator_refresh=;/);
    const guestWorkspace = await fetch(`${base}/workspace?city=sanaa`, { signal: AbortSignal.timeout(7000) });
    const guestWorkspaceHtml = await guestWorkspace.text();
    assert.equal(guestWorkspace.status, 200);
    assert.match(guestWorkspaceHtml, /الوصول إلى هذه المساحة غير متاح/);
    assert.doesNotMatch(guestWorkspaceHtml, /متجر الاختبار المنشور|لمحة السوق المنشور/);
    assert.equal(publicReads.length, 0, "unauthenticated page cannot read DSH");

    // This is a real empty browser-style POST: Next materializes its body as a
    // readable stream even when no bytes were sent. It must reach Identity.
    const passkeyOptions = await fetch(`${base}/api/auth/passkey/options`, {
      method: "POST", headers: { origin: base }, signal: AbortSignal.timeout(7000),
    });
    assert.equal(passkeyOptions.status, 200, "empty Passkey options POST must not be rejected as a body");
    const beginOptions = await passkeyOptions.json();
    assert.equal(beginOptions.options.publicKey.rpId, "localhost");
    assert.equal(optionsCalls, 1, "exactly one Identity ceremony should be requested");
    for (const mutation of [
      { headers: { origin: "http://attacker.invalid" } },
      { headers: { origin: base }, body: "forged" },
    ]) {
      const denied = await fetch(`${base}/api/auth/passkey/options`, {
        method: "POST", ...mutation, signal: AbortSignal.timeout(7000),
      });
      assert.equal(denied.status, 400, "forged or non-empty options POST must be rejected");
    }
    assert.equal(optionsCalls, 1, "invalid browser requests must not begin extra ceremonies");

    // Only the synthetic Identity test owner accepts this non-hardware proof.
    // Exercise the real Next BFF flow, not WebAuthn authenticator security.
    const assertion = {
      ceremonyId,
      credential: { type: "public-key", id: "synthetic-credential", rawId: "synthetic-credential", response: {} },
    };
    const forbiddenAssertion = await fetch(`${base}/api/auth/passkey/authentication`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({ ...assertion, actorId: "other-operator" }),
      signal: AbortSignal.timeout(7000),
    });
    assert.equal(forbiddenAssertion.status, 400, "caller cannot choose the authenticated actor");
    assert.equal(authenticationCalls, 0, "forged proof must not contact Identity");
    const authentication = await fetch(`${base}/api/auth/passkey/authentication`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify(assertion),
      signal: AbortSignal.timeout(7000),
    });
    assert.equal(authentication.status, 200, "valid synthetic proof must complete BFF admission");
    assert.equal(authenticationCalls, 1);
    const cookie = authentication.headers.get("set-cookie") ?? "";
    assert.match(cookie, /bthwani_operator_session=/);
    assert.match(cookie, /bthwani_operator_refresh=/);
    assert.match(cookie, /httponly/i, "Identity bearer must remain server-managed");
    assert.match(cookie, /samesite=strict/i);
    const sessionReadback = await fetch(`${base}/api/auth/session`, {
      headers: { cookie: `${cookiePrefix}bthwani_operator_session=${token}` }, signal: AbortSignal.timeout(7000),
    });
    assert.equal(sessionReadback.status, 200);
    const verifiedSession = await sessionReadback.json();
    assert.equal(verifiedSession.authenticated, true);
    assert.equal(verifiedSession.actorId, "operator-synthetic");
    assert.equal(verifiedSession.role, "operator");
    assert.equal(verifiedSession.originalOperator, false);
    assert.doesNotMatch(JSON.stringify(verifiedSession), new RegExp(token));

    const signedInRoot = await fetch(`${base}/`, {
      headers: { cookie: `${cookiePrefix}bthwani_operator_session=${token}` },
      redirect: "manual", signal: AbortSignal.timeout(7000),
    });
    assert.equal(signedInRoot.status, 307);
    assert.equal(signedInRoot.headers.get("location"), "/workspace");

    async function read(route, extra = {}) {
      const response = await fetch(base + route, {
        headers: { cookie: `${cookiePrefix}bthwani_operator_session=${token}`, ...extra },
        cache: "no-store", signal: AbortSignal.timeout(7000),
      });
      const html = await response.text();
      assert.equal(response.status, 200, `${route}: ${html.slice(0, 350)}`);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      return html;
    }
    let html = await read("/operations");
    assert.doesNotMatch(html, /الوصول إلى هذه المساحة غير متاح/);
    assert.match(html, /href="\/operations"/);
    assert.match(html, /تسجيل الخروج/, "authenticated workspace must offer a visible sign-out action");
    assert.doesNotMatch(html, /href="\/finance"/);
    assert.equal((html.match(/<nav\b[^>]*aria-label="التنقل الرئيسي"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /aria-label="تبويبات الأقسام"/);
    assert.ok(html.includes('href="/workspace"'));
    assert.doesNotMatch(html, /aria-label="تبويبات الوظائف"/);
    assert.ok(calls.includes("/v1/operators/me/permissions/operations"));
    html = await read("/workspace");
    assert.match(html, /مرحبًا بك في لوحة تحكم بثواني/);
    const dashboardMain = html.match(/<main\b[^>]*aria-labelledby="operator-home-title"[^>]*>[\s\S]*?<\/main>/u)?.[0] ?? "";
    assert.doesNotMatch(html, /مجموعات العمل|ملخص الصلاحيات الحالية|الوظائف المتاحة للمشغّل/);
    assert.match(html, /العمليات/);
    assert.match(html, /href="\/operations"/);
    assert.match(html, /href="\/captains"/);
    assert.doesNotMatch(html, /href="\/(?:finance|access|policies)"/);

    const permissionRoute = "/api/access/operators/synthetic-target/permissions/operations";
    const permissionAttempt = () => fetch(base + permissionRoute, {
      method: "PATCH",
      headers: { origin: base, cookie: `${cookiePrefix}bthwani_operator_session=${token}`,
        "X-BThwani-Operator": "operator-synthetic" },
      body: new URLSearchParams({ state: "ACTIVE", expectedVersion: "0",
        operationId: "synthetic-op-001", reason: "isolated authority check only" }),
      signal: AbortSignal.timeout(7000),
    });
    for (const [status, expected] of [[403,403], [503,503], [404,503], [401,401]]) {
      originalReviewStatus = status;
      const denied = await permissionAttempt();
      assert.equal(denied.status, expected, "original review must preserve the actual owner outcome");
      const accessPage = await read("/access");
      assert.match(accessPage, /الوصول إلى هذه المساحة غير متاح/);
      if (expected === 503) {
        assert.match(accessPage, /تعذّر التحقق من الجلسة والصلاحيات لدى Identity/);
        assert.doesNotMatch(await read("/operations"), /الوصول إلى هذه المساحة غير متاح/,
          "original-authority outage does not revoke independent effective grants");
      }
    }
    assert.ok(!calls.includes("/v1/operators/synthetic-target/permissions/operations"),
      "no unauthorized original permission mutation may reach Identity");
    originalReviewStatus = 200;
    assert.match(await read("/access"), /صلاحيات حسابك/);
    originalReviewStatus = 403;

    // The same real document requests exercise admission, the owner's
    // complete category total, bounded page counts and independent revisions.
    const marketRoute = "/workspace?city=sanaa";
    const noMarket = await read(marketRoute);
    assert.doesNotMatch(noMarket, /لمحة السوق المنشور/);
    assert.equal(publicReads.length, 0, "operations grant must not trigger market reads");

    const assertPageCounts = page => {
      assert.match(page, /<dd data-testid="market-page-open">6<\/dd>/);
      assert.match(page, /<dd data-testid="market-page-paused">4<\/dd>/);
      assert.match(page, /<p data-testid="market-page-scope">حالات المتاجر في الصفحة المعروضة:/);
      assert.match(page, /توجد صفحات أخرى/);
      assert.match(page, /هذه الأعداد تخص نتائج الصفحة ولا تثبت أهلية إتمام الطلب/);
    };
    const assertTotal = (page, value) => {
      assert.ok(page.includes('<dd data-testid="market-published-total">' + value + "</dd>"),
        "rendered total must match the complete owner category snapshot");
    };

    allowed.add("merchant");
    const merchantHtml = await read("/merchants");
    assert.match(merchantHtml, /aria-label="تبويبات الوظائف"/);
    assert.ok(merchantHtml.includes('href="/merchants/public-stores"'));
    assert.ok(!merchantHtml.includes('href="/finance"'));

    // Mix priority and non-priority grants: the retired priority-only projection
    // dropped Marketing, Studio and HR even though Identity admitted them.
    allowed.add("marketing");
    allowed.add("hr");
    try {
      const multipleGrantHome = await read("/workspace");
      const multipleGrantMain = multipleGrantHome.match(/<main\b[^>]*aria-labelledby="operator-home-title"[^>]*>[\s\S]*?<\/main>/u)?.[0] ?? "";
      for (const href of ["/operations", "/captains", "/merchants", "/marketing", "/studio", "/hr"]) {
        assert.equal(multipleGrantMain.split(`href="${href}"`).length - 1, 1, `Home retains exactly one authorized destination: ${href}`);
      }
      for (const href of ["/finance", "/access", "/policies"]) {
        assert.ok(!multipleGrantMain.includes(`href="${href}"`), `Home hides unauthorized destination: ${href}`);
      }
    } finally {
      allowed.delete("marketing");
      allowed.delete("hr");
    }
    const marketHtml = await read(marketRoute);
    assert.match(marketHtml, /لمحة السوق المنشور/);
    assert.match(marketHtml, /متجر الاختبار المنشور/);
    assert.match(marketHtml, /عدد النتائج/);
    assert.ok(marketHtml.includes('href="/merchants/public-stores?city=sanaa"'));
    assertTotal(marketHtml, "12");
    assertPageCounts(marketHtml);
    assert.match(marketHtml, /جميع تصنيفات السوق المنشور في المدينة/);
    assert.ok(publicReads.includes("/v1/public/stores"));
    assert.ok(publicReads.includes("/v1/public/verticals"));

    verticalPageIncomplete = true;
    const incompleteMarket = await read(marketRoute);
    assertTotal(incompleteMarket, "غير متاح");
    assertPageCounts(incompleteMarket);
    assert.match(incompleteMarket, /الإجمالي غير مؤكد/);
    verticalPageIncomplete = false;

    verticalRevision = 4;
    const mismatchedMarket = await read(marketRoute);
    assertTotal(mismatchedMarket, "12");
    assertPageCounts(mismatchedMarket);
    assert.match(mismatchedMarket, /مراجعتا قائمة المتاجر والتصنيفات مختلفتان/);
    assert.match(mismatchedMarket, /لا تُدمج القراءتان في نسبة أو نتيجة واحدة/);
    verticalRevision = 3;

    const successfulMarketReads = publicReads.length;
    const invalidMarket = await read("/workspace?city=..%2Faccess");
    assert.match(invalidMarket, /معاملات المدينة غير صالحة/);
    assert.equal(publicReads.length, successfulMarketReads, "invalid city must not reach DSH");

    dshAvailable = false;
    const unavailableMarket = await read(marketRoute);
    assert.match(unavailableMarket, /تعذّر تأكيد المتاجر المنشورة من DSH/);
    assert.doesNotMatch(unavailableMarket, /متجر الاختبار المنشور/);
    assertTotal(unavailableMarket, "غير متاح");
    assert.doesNotMatch(unavailableMarket, /data-testid="market-page-open"/);
    dshAvailable = true;

    allowed.delete("merchant");
    allowed.add("catalog");
    const catalogOnlyMarket = await read(marketRoute);
    assert.ok(catalogOnlyMarket.includes('href="/catalog/categories?city=sanaa"'));
    assert.ok(!catalogOnlyMarket.includes('href="/merchants/public-stores?city=sanaa"'));
    assertTotal(catalogOnlyMarket, "12");
    assertPageCounts(catalogOnlyMarket);

    const products = await read("/catalog/products");
    assert.match(products, /اختيار متجر منشور/);
    assert.match(products, /<option value="sanaa"/);
    assert.match(products, /action="\/catalog\/products"/);
    const productStores = await read("/catalog/products?city=sanaa");
    assert.match(productStores, /href="\/catalog\/products\?store=market-sanaa"/);
    const pickerSearch = marketStores[0].name;
    const searchedProducts = await read("/catalog/products?city=sanaa&storeQ=" + encodeURIComponent(pickerSearch));
    assert.equal(lastPublicStoreQuery, pickerSearch);
    assert.ok(searchedProducts.includes('href="/catalog/products?store=market-sanaa"'));
    assert.ok(!searchedProducts.includes('href="/catalog/products?store=market-sanaa-2"'));

    verticalPageIncomplete = true;
    const categories = await read("/catalog/categories?city=sanaa");
    assert.match(categories, /<strong>grocery<\/strong>/);
    assert.match(categories, /cursor=fixture-vertical-next/);
    const nextCategories = await read("/catalog/categories?city=sanaa&cursor=fixture-vertical-next");
    assert.match(nextCategories, /<strong>pharmacy<\/strong>/);
    assert.doesNotMatch(nextCategories, /<strong>grocery<\/strong>/);
    verticalPageIncomplete = false;

    const taxonomyRoute = "/catalog/categories?vertical=grocery";
    const registry = await read("/catalog/categories");
    assert.match(registry, /التصنيفات المركزية/);
    assert.match(registry, /href="\/catalog\/categories\?vertical=grocery"/);
    assert.match(registry, /unpublished-00/);
    assert.match(registry, /verticalAfter=unpublished-18/);
    const nextRegistry=await read("/catalog/categories?verticalAfter=unpublished-18");
    assert.match(nextRegistry, /z-inactive/);
    assert.match(nextRegistry, /غير مفعّل/);
    assert.doesNotMatch(nextRegistry, /vertical=grocery/);
    const beforeInvalidRegistry=calls.filter(route=>route==="/v1/operators/verticals").length;
    assert.match(await read("/catalog/categories?vertical=grocery&verticalAfter=food"), /role="alert"/);
    assert.equal(calls.filter(route=>route==="/v1/operators/verticals").length,beforeInvalidRegistry);
    assert.match(registry, /حفظ المجال لدى DSH/);
    const verticalEndpoint="/api/catalog/verticals/grocery";
    const verticalCommand={operationId:"vertical-change-001",expectedVersion:1,active:false,reason:"Reviewed"};
    const writeVertical=(body=JSON.stringify(verticalCommand),extra={})=>fetch(base+verticalEndpoint,{
      method:"PUT",headers:{cookie:`${cookiePrefix}bthwani_operator_session=${token}`,origin:base,"content-type":"application/json","X-BThwani-Operator":"operator-synthetic",...extra},body,signal:AbortSignal.timeout(12000),
    });
    assert.equal((await writeVertical(undefined,{origin:"http://attacker.invalid"})).status,400);
    assert.equal((await writeVertical(undefined,{"X-BThwani-Operator":"other"})).status,403);
    assert.equal((await writeVertical(JSON.stringify(verticalCommand).replace('"active":false','"active":false,"active":true'))).status,400);
    assert.equal(verticalWrites.length,0);
    verticalReplyLost=true;
    assert.equal((await writeVertical()).status,503);
    verticalReplyLost=false;
    const verticalReplay=await writeVertical();
    assert.equal(verticalReplay.status,200);
    assert.deepEqual(await verticalReplay.json(),{actorId:"operator-synthetic",operationId:verticalCommand.operationId,vertical:verticalItems[0],replay:true});
    assert.equal(verticalItems[0].version,2);
    assert.equal(verticalItems[0].active,false);
    assert.equal(verticalWrites.length,2);
    assert.equal((await writeVertical(JSON.stringify({...verticalCommand,active:true}))).status,409);
    const taxonomy = await read(taxonomyRoute);
    assert.match(taxonomy, /تصنيف الاختبار 1/);
    assert.match(taxonomy, /after=category-20/);
    assert.match(taxonomy, /حفظ التصنيف لدى DSH/);
    const taxonomyNext = await read(taxonomyRoute + "&after=category-20");
    assert.match(taxonomyNext, /تصنيف الاختبار 21/);
    assert.match(taxonomyNext, /غير مفعّل/);
    const categoryReadsBeforeInvalid = categoryReads.length;
    assert.match(await read(taxonomyRoute + "&city=sanaa"), /role="alert"/);
    assert.match(await read(taxonomyRoute + "&after=."), /role="alert"/);
    assert.equal(categoryReads.length, categoryReadsBeforeInvalid);
    const categoryEndpoint = "/api/catalog/verticals/grocery/categories/category-01";
    const categoryCommand = { operationId: "category-change-001", expectedVersion: 1, parentId: null, name: "تصنيف معدّل", active: true, reason: "Reviewed" };
    const writeCategory = (body = JSON.stringify(categoryCommand), extra = {}) => fetch(base + categoryEndpoint, {
      method: "PUT", headers: { cookie: `${cookiePrefix}bthwani_operator_session=${token}`, origin: base, "content-type": "application/json",
        "X-BThwani-Operator": "operator-synthetic", ...extra }, body, signal: AbortSignal.timeout(12000),
    });
    assert.equal((await writeCategory(undefined, { origin: "http://attacker.invalid" })).status, 400);
    assert.equal((await writeCategory(undefined, { "X-BThwani-Operator": "other" })).status, 403);
    assert.equal((await writeCategory(JSON.stringify(categoryCommand).replace('"expectedVersion":1', '"expectedVersion":1,"expectedVersion":2'))).status, 400);
    assert.equal(categoryWrites.length, 0);
    categoryReplyLost = true;
    assert.equal((await writeCategory()).status, 503);
    categoryReplyLost = false;
    const categoryReplay = await writeCategory();
    assert.equal(categoryReplay.status, 200);
    assert.deepEqual(await categoryReplay.json(), { actorId: "operator-synthetic", operationId: categoryCommand.operationId, category: categoryItems[0], replay: true });
    assert.equal(categoryItems[0].version, 2);
    assert.equal(categoryWrites.length, 2);
    assert.match(await read(taxonomyRoute), /تصنيف معدّل/);
    assert.equal((await writeCategory(JSON.stringify({ ...categoryCommand, name: "different" }))).status, 409);

    const readsBeforeInvalidScope = publicReads.length;
    for (const route of [
      "/catalog/products?city=sanaa&store=market-sanaa",
      "/catalog/products?city=sanaa&city=aden",
      "/catalog/products?city=sanaa&storeCursor=.",
      "/catalog/products?storeQ=tea",
      "/catalog/categories?city=sanaa&q=tea",
      "/catalog/categories?city=sanaa&vertical=grocery",
      "/catalog/categories?cursor=fixture-vertical-next",
      "/catalog/categories?city=sanaa&cursor=.",
    ]) {
      const invalid = await read(route);
      assert.match(invalid, /role="alert"/, route);
      assert.equal(publicReads.length, readsBeforeInvalidScope, route + " must not dispatch a DSH read");
    }

    const productQuery = "/catalog/products?store=market-sanaa&q=%D8%AF%D9%82%D9%8A%D9%82";
    const productOffers = await read(productQuery);
    assert.match(productOffers, /دقيق الاختبار/);
    assert.match(productOffers, /1350/);
    assert.ok(publicReads.includes("/v1/public/stores/market-sanaa/offers"));

    const marketplaceQuery = "/catalog/products?mode=marketplace&city=sanaa&vertical=grocery&q=" + encodeURIComponent("دقيق");
    const marketplacePage = await read(marketplaceQuery);
    assert.match(marketplacePage, /دقيق السوق/);
    assert.match(marketplacePage, /متجر الاختبار المنشور/);
    assert.match(marketplacePage, /cursor=market-offers-next/);
    assert.ok(publicReads.includes("/v1/public/offers"));
    const nextMarketplace = await read(marketplaceQuery + "&cursor=market-offers-next");
    assert.match(nextMarketplace, /offer-market-sanaa-2/);
    assert.doesNotMatch(nextMarketplace, /offer-market-sanaa<\/code>/);
    const beforeInvalidMarket = publicReads.length;
    assert.match(await read(marketplaceQuery + "&store=market-sanaa"), /role="alert"/);
    assert.equal(publicReads.length, beforeInvalidMarket);
    assert.match(await read(marketplaceQuery + "&cursor=expired"), /العودة إلى أول صفحة/);

    dshAvailable = false;
    const marketOffline = await read(marketplaceQuery);
    assert.match(marketOffline, /تعذّر تأكيد عروض السوق/);
    assert.doesNotMatch(marketOffline, /دقيق السوق/);
    const productsOffline = await read(productQuery);
    assert.match(productsOffline, /تعذّر تأكيد المتجر أو عروضه المنشورة/);
    assert.doesNotMatch(productsOffline, /دقيق الاختبار/);
    dshAvailable = true;

    allowed.delete("catalog");
    const readsBeforeRevocation = publicReads.length;
    const revokedProducts = await read(productQuery);
    assert.match(revokedProducts, /الوصول إلى هذه المساحة غير متاح/);
    assert.doesNotMatch(revokedProducts, /دقيق الاختبار/);
    assert.match(await read(marketplaceQuery), /الوصول إلى هذه المساحة غير متاح/);
    assert.equal(publicReads.length, readsBeforeRevocation, "catalog revocation stops Product reads");
    const deniedCategoryReads = categoryReads.length;
    const deniedCategoryWrites = categoryWrites.length;
    assert.match(await read(taxonomyRoute), /الوصول إلى هذه المساحة غير متاح/);
    assert.equal((await writeCategory()).status, 403);
    assert.equal(categoryReads.length, deniedCategoryReads);
    assert.equal(categoryWrites.length, deniedCategoryWrites);

    html = await read("/finance", { "x-bthwani-route": "/operations" });
    assert.match(html, /الوصول إلى هذه المساحة غير متاح/);
    assert.doesNotMatch(html, /href="\/finance"/);

    allowed.delete("operations");
    html = await read("/operations");
    assert.match(html, /الوصول إلى هذه المساحة غير متاح/, "grant revocation takes effect on next request");
    html = await read("/");
    assert.match(html, /تم التحقق من حسابك/);
    assert.match(html, /تسجيل الخروج/);
    assert.doesNotMatch(html, /href="\/(?:workspace|operations|captains)"/);
    allowed.add("operations");

    role = "merchant";
    html = await read("/operations");
    assert.match(html, /الوصول إلى هذه المساحة غير متاح/, "wrong Identity role");
    role = "operator";

    actorMismatch = true;
    html = await read("/operations");
    assert.match(html, /الوصول إلى هذه المساحة غير متاح/, "cross-actor grant spoof");
    actorMismatch = false;

    ownerAvailable = false;
    html = await read("/operations");
    assert.match(html, /الوصول إلى هذه المساحة غير متاح/, "owner outage cannot grant permission");
    assert.match(html, /تعذّر التحقق من الجلسة والصلاحيات لدى Identity/);
    assert.doesNotMatch(html, /href="\/(?:workspace|operations|captains)"/);
    html = await read("/");
    assert.match(html, /تعذّر التحقق من الجلسة والصلاحيات لدى Identity/);
    ownerAvailable = true;
    assert.match(await read("/operations"), /href="\/captains"/, "owner recovery restores current grants");

    const rejected = await fetch(`${base}/api/auth/session`, {
      method: "POST",
      headers: { origin: "http://attacker.invalid", cookie: `${cookiePrefix}bthwani_operator_session=${token}` },
    });
    assert.equal(rejected.status, 400, "cross-origin logout must not revoke a session");
    assert.equal(revokeCalls, 0);

    const withBody = await fetch(`${base}/api/auth/session`, {
      method: "POST",
      headers: { origin: base, cookie: `${cookiePrefix}bthwani_operator_session=${token}` },
      body: "unexpected payload",
    });
    assert.equal(withBody.status, 400, "logout must reject a non-empty body");
    assert.equal(revokeCalls, 0);

    ownerAvailable = false;
    const unconfirmed = await fetch(`${base}/api/auth/session`, {
      method: "POST",
      headers: { origin: base, cookie: `${cookiePrefix}bthwani_operator_session=${token}` },
    });
    assert.equal(unconfirmed.status, 503, "Identity outage must not be reported as a successful logout");
    assert.equal(unconfirmed.headers.get("set-cookie"), null, "unknown revocation retains the retry credential");
    assert.equal(revokeCalls, 0);
    ownerAvailable = true;
    // A status without the canonical Identity receipt is not evidence of revocation.
    for (const mode of ["malformed-401", "malformed-204"]) {
      revokeReply = mode;
      const unknown = await fetch(`${base}/api/auth/session`, {
        method: "POST",
        headers: { origin: base, cookie: `${cookiePrefix}bthwani_operator_session=${token}` },
      });
      assert.equal(unknown.status, 503, mode);
      assert.equal(unknown.headers.get("set-cookie"), null, mode);
      assert.equal(revokeCalls, 0);
    }
    revokeReply = "normal";

    const logout = await fetch(`${base}/api/auth/session`, {
      method: "POST",
      headers: { origin: base, cookie: `${cookiePrefix}bthwani_operator_session=${token}` },
    });
    assert.equal(logout.status, 204, "browser logout must invoke Identity revocation");
    assert.match(logout.headers.get("set-cookie") ?? "", /bthwani_operator_session=;/);
    assert.equal(revokeCalls, 1, "logout must send a single DELETE to Identity");
    html = await read("/operations");
    assert.match(html, /الوصول إلى هذه المساحة غير متاح/, "revoked cookie cannot reopen workspace");
  });
});

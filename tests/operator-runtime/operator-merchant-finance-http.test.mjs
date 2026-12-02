import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { freePort, operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";

const token = Buffer.alloc(32, 19).toString("base64url");
const cases = [
  ["partner-store-commissions", "merchant-store-commissions"],
  ["partner-commission-receivables", "merchant-commission-receivables"],
];


test("merchant finance routes keep protected real-HTTP backward compatibility", {
  timeout: 60000,
}, async t => {
  const { app: panel, nextCli, mode, env } = operatorInvocation([]);
  const permissions = new Set(["finance"]);
  let identityAvailable = true;
  let standingMode = "ready";
  const ownerCalls = [];
  const expiry = new Date(Date.now() + 10 * 60_000).toISOString();
  const owner = createServer((request, response) => {
    const route = new URL(request.url ?? "/", "http://localhost").pathname;
    ownerCalls.push(route);
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    const send = (status, data) => { response.writeHead(status); response.end(JSON.stringify(data)); };
    if (!identityAvailable) return send(503, { error: "OWNER_UNAVAILABLE" });
    if (request.headers.authorization !== "Bearer " + token) {
      return send(401, { error: "UNAUTHORIZED" });
    }
    if (route === "/v1/operators/stores/store-a/financial-standing") {
      if (!permissions.has("finance") || standingMode === "denied") return send(403, { code: "STORE_OPERATION_FORBIDDEN" });
      if (standingMode === "unavailable") return send(503, { code: "STORE_OWNER_UNAVAILABLE" });
      return send(200, { actorId: standingMode === "foreign" ? "foreign-operator" : "operator-finance-rename",
        storeId: "store-a", ownerActorId: "merchant-private",
        relation: standingMode === "changed" ? "MARKETPLACE" : "DIRECT" });
    }
    if (route === "/v1/operators/stores/absent/financial-standing") {
      return send(404, { code: "STORE_NOT_FOUND" });
    }
    if (route === "/v1/operators/stores/store-a/commercial-agreement") {
      return permissions.has("finance") ? send(200, {storeId:"store-a", proposal:{
        version:2,operationId:"proposal-0002",storeRelation:"DIRECT",feeModel:"SUBSCRIPTION",collector:"STORE_MANAGED",
        currency:"YER",commissionBasisPoints:null,subscriptionAmountYer:"9007199254740993",subscriptionPeriodDays:30,
        fulfillmentModes:["CUSTOMER_PICKUP"],proposedEffectiveAt:"2027-01-01T00:00:00Z",
        reviewState:"REVIEW_APPROVED_PENDING_ACTIVATION",
      }}) : send(403,{error:"FORBIDDEN"});
    }
    if (route === "/v1/operators/stores/absent/commercial-agreement") {
      return send(200,{storeId:"absent",proposal:null});
    }
    if (route === "/v1/sessions/current") {
      return send(200, {
        actorId: "operator-finance-rename", role: "operator", sessionExpiresAt: expiry,
      });
    }
    const prefix = "/v1/operators/me/permissions/";
    if (route.startsWith(prefix)) {
      const permission = route.slice(prefix.length);
      return permissions.has(permission)
        ? send(200, { actorId: "operator-finance-rename", permission })
        : send(403, { error: "FORBIDDEN" });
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
  const base = "http://localhost:" + port;
  const cookiePrefix = "identity." + Buffer.from("http://127.0.0.1:" + ownerPort).toString("hex") + ".";

  const request = async (route) => {
    return fetch(base + route, {
      headers: { cookie: cookiePrefix + "bthwani_operator_session=" + token },
      redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(7000),
    });
  };
  await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", String(port)],
    { cwd: panel, env: { ...env, BTHWANI_ISOLATED_TEST_MODE: "true",
      OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true",
      OPERATOR_PASSKEY_BROWSER_ORIGIN: base,
      OPERATOR_PASSKEY_IDENTITY_ORIGIN: "http://127.0.0.1:" + ownerPort,
      OPERATOR_POLICY_DSH_ORIGIN: "http://127.0.0.1:" + ownerPort,
      OPERATOR_FINANCE_WLT_ORIGIN: "http://127.0.0.1:" + ownerPort } }, "http://127.0.0.1:" + port, async () => {
    for (const [legacy, canonical] of cases) {
      const canonicalResponse = await request("/finance/" + canonical);
      const canonicalHtml = await canonicalResponse.text();
      assert.equal(canonicalResponse.status, 200, canonicalHtml.slice(0, 400));
      assert.match(canonicalResponse.headers.get("cache-control") ?? "", /no-store/);

      const oldResponse = await request("/finance/" + legacy);
      assert.equal(oldResponse.status, 307, "old " + legacy + " redirects");
      assert.equal(oldResponse.headers.get("location"), "/finance/" + canonical);
      await oldResponse.arrayBuffer();

      permissions.clear();
      permissions.add("merchant");
      const deniedLegacy = await request("/finance/" + legacy);
      const deniedHtml = await deniedLegacy.text();
      assert.equal(deniedLegacy.status, 200, "workspace gate owns denied responses");
      assert.equal(deniedLegacy.headers.get("location"), null);
      assert.ok(!deniedHtml.includes('href="/finance/' + canonical + '"'));
      assert.doesNotMatch(deniedHtml, /data-owner-readback="ready"/);
      assert.match(deniedHtml, /id="workspace-denied-title"/);
      const deniedCanonical = await request("/finance/" + canonical);
      assert.equal(deniedCanonical.status, 200);
      assert.match(await deniedCanonical.text(), /id="workspace-denied-title"/);
      permissions.clear();
      permissions.add("finance");
    }
    const financeHome = await request("/finance");
    assert.equal(financeHome.status, 200);
    const financeHtml = await financeHome.text();
    assert.match(financeHtml, /action="\/finance\/merchant-store-commissions"/);
    assert.match(financeHtml, /name="storeId"/);
    assert.equal(ownerCalls.filter(path => path.includes("/commercial-agreement")).length, 0);
    permissions.clear();
    permissions.add("merchant");
    const deniedHome = await request("/finance");
    const deniedHomeHtml = await deniedHome.text();
    assert.match(deniedHomeHtml, /id="workspace-denied-title"/);
    assert.doesNotMatch(deniedHomeHtml, /action="\/finance\/merchant-store-commissions"/);
    permissions.clear();
    permissions.add("finance");
    const review = await request("/finance/merchant-store-commissions?storeId=store-a");
    assert.equal(review.status,200);
    const html=await review.text();
    assert.match(html,/data-owner-readback="ready"/);
    assert.match(html,/9007199254740993/);
    assert.match(html,/بانتظار التفعيل/);
    assert.match(html, /data-dsh-standing="ready"/);
    assert.doesNotMatch(html, /merchant-private/);
    standingMode = "changed";
    const changed = await request("/finance/merchant-store-commissions?storeId=store-a");
    assert.match(await changed.text(), /data-standing-mismatch="true"/);
    standingMode = "unavailable";
    const unavailable = await request("/finance/merchant-store-commissions?storeId=store-a");
    const unavailableHtml = await unavailable.text();
    assert.match(unavailableHtml, /data-dsh-standing="unavailable"/);
    assert.match(unavailableHtml, /data-owner-readback="ready"/);
    standingMode = "denied";
    const deniedBefore = ownerCalls.filter(path => path.includes("/commercial-agreement")).length;
    const standingDenied = await request("/finance/merchant-store-commissions?storeId=store-a");
    const standingDeniedHtml = await standingDenied.text();
    assert.match(standingDeniedHtml, /data-dsh-standing="denied"/);
    assert.doesNotMatch(standingDeniedHtml, /9007199254740993/);
    assert.equal(ownerCalls.filter(path => path.includes("/commercial-agreement")).length, deniedBefore);
    standingMode = "foreign";
    const foreign = await request("/finance/merchant-store-commissions?storeId=store-a");
    const foreignHtml = await foreign.text();
    assert.match(foreignHtml, /data-dsh-standing="invalid"/);
    assert.doesNotMatch(foreignHtml, /9007199254740993|foreign-operator|merchant-private/);
    assert.equal(ownerCalls.filter(path => path.includes("/commercial-agreement")).length, deniedBefore);
    standingMode = "ready";
    const absent = await request("/finance/merchant-store-commissions?storeId=absent");
    assert.match(await absent.text(),/data-owner-readback="absent"/);
    const before=ownerCalls.filter(path=>path.includes("/commercial-agreement")).length;
    const invalid = await request("/finance/merchant-store-commissions?storeId=store-a&storeId=store-b");
    assert.doesNotMatch(await invalid.text(),/data-owner-readback="ready"/);
    assert.equal(ownerCalls.filter(path=>path.includes("/commercial-agreement")).length,before);
    permissions.clear();
    permissions.add("merchant");
    const denied = await request("/finance/merchant-store-commissions?storeId=store-a");
    assert.doesNotMatch(await denied.text(),/9007199254740993/);
    assert.equal(ownerCalls.filter(path=>path.includes("/commercial-agreement")).length,before);
    permissions.clear();
    permissions.add("finance");
    identityAvailable = false;
    const outage = await request("/finance/partner-store-commissions");
    assert.equal(outage.status, 200);
    assert.equal(outage.headers.get("location"), null);
    assert.match(await outage.text(), /id="workspace-denied-title"/);
    assert.ok(ownerCalls.includes("/v1/operators/me/permissions/finance"));
  });
});

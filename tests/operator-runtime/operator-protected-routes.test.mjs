import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceRegistry } from "../../apps/control-panel/src/features/navigation/workspace-registry.ts";
import { freePort, operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";



test("Operator routes and the browser session endpoint fail closed on the production host", {
  timeout: 60000,
}, async () => {
  const { app: panel, nextCli, mode, env } = operatorInvocation([]);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", String(port)],
    { cwd: panel, env: { ...env } }, "http://127.0.0.1:" + port, async () => {
    const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10000) });
    assert.equal(health.status, 404);
    assert.match(await health.text(), /الصفحة غير موجودة/);
    const entry = await fetch(`${base}/`, { signal: AbortSignal.timeout(10000) });
    assert.equal(entry.status, 200);
    const entryHtml = await entry.text();
    assert.doesNotMatch(entryHtml, /href="\/health"/);
    assert.match(entryHtml, /تسجيل دخول المشغّلين غير متاح على هذه النسخة/);
    assert.doesNotMatch(entryHtml, /تسجيل الدخول بمفتاح المرور/);
    assert.doesNotMatch(entryHtml, /الأقسام الرئيسية \(تتطلب تسجيل الدخول\)|معاينة الأقسام غير المتاحة قبل الدخول|aria-label="تبويبات الوظائف"/);
    assert.doesNotMatch(entryHtml, /operator-sections-title|aria-label="التنقل الرئيسي"/);
    assert.match(entryHtml, /دخول المشغّل/);
    for (const { href } of workspaceRegistry) {
      assert.ok(!entryHtml.includes(`href="${href}"`), `guest entry exposed ${href}`);
    }
    for (const route of ["/operations", "/operations/store-availability?storeId=market-sanaa", "/merchants/stores/synthetic", "/merchants/public-stores?city=sanaa", "/merchants/public-stores/market-sanaa?city=sanaa", "/finance", "/finance/merchant-store-commissions", "/finance/merchant-commission-receivables", "/finance/partner-store-commissions", "/finance/partner-commission-receivables", "/access", "/policies/stage-sla"]) {
      const response = await fetch(base + route, {
        headers: { "x-operator-role": "operator", "x-actor-id": "forged-actor", Cookie: "operator=forged" },
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(response.status, 200, route);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/, route);
      const html = await response.text();
      assert.match(html, /الوصول إلى هذه المساحة غير متاح/, route);
      assert.match(html, /href="\/"[^>]*>فتح صفحة دخول المشغّل<\/a>/, route);
      assert.match(html, /aria-label="التنقل الرئيسي"/, route);
      assert.doesNotMatch(html, /href="\/health"/, route);
      assert.doesNotMatch(html, /href="\/(?:workspace|operations|catalog|finance|access|policies)"/, route);
      assert.doesNotMatch(html, /data-owner-readback="ready"/, route);
    }
    for (const method of ["GET", "POST"]) {
      const response = await fetch(`${base}/api/auth/session`, {
        method,
        headers: { "x-operator-role": "operator", Authorization: "Bearer forged" },
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(response.status, 503, method);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/, method);
      assert.equal((await response.json()).code, "OPERATOR_SESSION_UNAVAILABLE");
    }
    const permissionChange = await fetch(`${base}/api/access/operators/synthetic/permissions/operations`, {
      method: "PATCH",
      headers: { Origin: base },
      body: new URLSearchParams({
        state: "ACTIVE", expectedVersion: "0", operationId: "permission-op-1", reason: "isolated check only",
      }),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(permissionChange.status, 503);
    assert.match(permissionChange.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await permissionChange.json(), { code: "OWNER_UNAVAILABLE" });
  });
});

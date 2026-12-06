import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceRegistry } from "../../apps/control-panel/src/features/navigation/workspace-registry.ts";
import { assertOperatorPolicy, freePort, operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";
import { navigate, operatorOrigin, withOperatorBrowser } from "./operator-browser-fixture.mjs";

const routes = [...new Set([
  ...workspaceRegistry.map(entry => entry.href),
  "/operations/store-availability?storeId=market-sanaa",
  "/merchants/stores/synthetic",
  "/merchants/public-stores?city=sanaa",
  "/merchants/public-stores/market-sanaa?city=sanaa",
  "/finance/merchant-store-commissions",
  "/finance/merchant-commission-receivables",
  "/finance/partner-store-commissions",
  "/finance/partner-commission-receivables",
  "/policies/stage-sla",
  "/hr/employees",
  "/captains/registrations",
])];

// Check the historical HTTP surface, not the browser route interception.
// All requests are anonymous, isolated and use no real credential or record.
const retired = [
  ["GET", "/api/auth/session"], ["POST", "/api/auth/session"],
  ["POST", "/api/auth/passkey/options"], ["POST", "/api/auth/passkey/authentication"],
  ["POST", "/api/auth/passkey/bootstrap/options"], ["POST", "/api/auth/passkey/bootstrap"],
  ["POST", "/api/auth/passkey/recovery/options"], ["POST", "/api/auth/passkey/recovery"],
  ["PATCH", "/api/access/operators/synthetic/permissions/operations"],
  ["GET", "/api/captains"], ["GET", "/api/captains/synthetic/standing"],
  ["PATCH", "/api/captains/synthetic/standing"],
  ["PUT", "/api/catalog/verticals/synthetic"], ["PUT", "/api/catalog/verticals/synthetic/categories/synthetic"],
  ["POST", "/api/finance/stores/synthetic/commercial-agreement/proposals"],
  ["POST", "/api/finance/stores/synthetic/commercial-agreement/decisions"],
  ["PATCH", "/api/operations/stores/synthetic/availability"],
  ["GET", "/api/policies/cities/synthetic"], ["PATCH", "/api/policies/cities/synthetic"], ["POST", "/api/policies/cities/synthetic"],
  ["GET", "/api/policies/cities/synthetic/store-registration/DIRECT"],
  ["PATCH", "/api/policies/cities/synthetic/store-registration/DIRECT"],
];

test("Guest Operator documents expose no privileged navigation or owner projection; every retired relay is absent", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const page = await ui.page();
    const origin = operatorOrigin;
    const owner = () => ui.events.filter(e => e.owner === "dsh" || e.owner === "wlt");
    async function noPrivate() {
      for (const {href} of workspaceRegistry) assert.equal(await page.locator('a[href="' + href + '"]').count(),0,href);
      assert.equal(await page.locator('[data-owner-readback="ready"]').count(),0);
      assert.equal(await page.locator('a[href="/health"]').count(),0);
    }
    await navigate(page,"/");
    await page.locator("#operator-passkey-sign-in").waitFor();
    await noPrivate();
    assert.equal(await page.locator("#operator-root-bootstrap-title").count(),1);
    assert.equal(await page.locator("#operator-passkey-recovery-title").count(),0);
    await page.setExtraHTTPHeaders({"x-operator-role":"operator","x-actor-id":"synthetic-forged"});
    for(const route of routes){
      await navigate(page,route);
      await page.locator("#workspace-denied-title").waitFor();
      await page.locator('main a[href="/"]').waitFor();
      await noPrivate();
      assert.equal(new URL(page.url()).pathname,new URL(route,origin).pathname);
    }
    assert.deepEqual(owner(),[]);
    const nonces = new Set();
    for(const route of ["/","/workspace","/finance/merchant-store-commissions"]){
      const response=await fetch(origin+route,{headers:{"x-operator-role":"operator","x-actor-id":"synthetic-forged","x-nonce":"synthetic-forged"},redirect:"manual",signal:AbortSignal.timeout(15000)});
      assert.equal(response.status,200,route);
      const nonce=assertOperatorPolicy(response,route,true);
      assert.notEqual(nonce,"synthetic-forged");
      assert.ok(!nonces.has(nonce));
      nonces.add(nonce);
      assert.equal(response.headers.get("set-cookie"),null);
      const html=await response.text();
      assert.doesNotMatch(html,/data-owner-readback="ready"|href="\/health"/);
      for(const {href} of workspaceRegistry)assert.ok(!html.includes('href="'+href+'"'),route+" exposed "+href);
    }
    const missing = await fetch(origin+"/health",{signal:AbortSignal.timeout(15000)});
    assert.equal(missing.status,404);
    await missing.body?.cancel();
    for(const [method,route] of retired){
      const response=await fetch(origin+route,{method,redirect:"manual",signal:AbortSignal.timeout(15000)});
      assert.equal(response.status,404,method+" "+route);
      assert.match(response.headers.get("cache-control")??"",/no-store/);
      assert.equal(response.headers.get("set-cookie"),null);
      await response.body?.cancel();
    }
    assert.deepEqual(owner(),[]);
    await page.close();
  }, { bootstrap: true });
});

test("Production Operator documents retain the private SSR policy and no retired relay", { timeout: 120000 }, async () => {
  const {app,nextCli,mode,env}=operatorInvocation([]);
  const port=await freePort(), origin="http://127.0.0.1:"+port;
  await withOperatorHost(process.execPath,[nextCli,mode,"-H","127.0.0.1","-p",String(port)],{cwd:app,env},origin,async()=>{
    const nonces=new Set();
    for(const route of ["/",...routes]){
      const response=await fetch(origin+route,{redirect:"manual",signal:AbortSignal.timeout(15000),headers:{"x-operator-role":"operator","x-actor-id":"synthetic-forged","x-nonce":"synthetic-forged"}});
      assert.equal(response.status,200,route);
      const nonce=assertOperatorPolicy(response,route,false);
      assert.notEqual(nonce,"synthetic-forged");
      assert.ok(!nonces.has(nonce));nonces.add(nonce);
      assert.equal(response.headers.get("set-cookie"),null);
      const html=await response.text();
      assert.doesNotMatch(html,/data-owner-readback="ready"|href="\/health"/);
      for(const {href} of workspaceRegistry)assert.ok(!html.includes('href="'+href+'"'),route+" exposed "+href);
    }
    const missing=await fetch(origin+"/health",{signal:AbortSignal.timeout(15000)});
    assert.equal(missing.status,404);await missing.body?.cancel();
    for(const [method,route] of retired){
      const response=await fetch(origin+route,{method,redirect:"manual",signal:AbortSignal.timeout(15000)});
      assert.equal(response.status,404,method+" "+route);
      assert.match(response.headers.get("cache-control")??"",/no-store/);
      assert.equal(response.headers.get("set-cookie"),null);await response.body?.cancel();
    }
  });
});

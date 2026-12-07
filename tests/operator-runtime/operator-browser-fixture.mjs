import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after } from "node:test";
import { chromium } from "playwright";
import { operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";

export const operatorOrigin = "http://localhost:13000";
const identityOrigin = "http://identity.bthwani.localhost:3211";
const dshOrigin = "http://dsh.bthwani.localhost:3212";
const wltOrigin = "http://wlt.bthwani.localhost:3213";
export const principal = (actorId = "operator-synthetic", familyId = "12345678-1234-4234-8234-123456789abc") =>
  ({ actorId, familyId, role: "operator", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });

// Local live tests attach to the one admitted development Chrome. Each test
// owns a fresh BrowserContext; the native CDP attachment is reused per suite.
// Playwright's connected browser.close() closes the CDP transport, not Chrome.
const live = process.env.OPERATOR_RUNTIME_LIVE === "true";
let developmentAttachment;
if (live) {
  after(async () => {
    if (developmentAttachment) {
      const browser = await developmentAttachment.catch(() => null);
      if (browser) await browser.close();
    }
  });
}

/** Actual Next and Chromium, isolated browser storage and synthetic owner
 * responses. No real owner traffic, credentials, funds or persisted claims.
 * Native owner integration tests remain responsible for real authorization. */
export async function withOperatorBrowser(run, { bootstrap = false, recovery = false } = {}) {
  const verify = async () => {
    if (live && !developmentAttachment) {
      developmentAttachment = chromium.connectOverCDP("http://127.0.0.1:9222", { noDefaults: true });
    }
    const browser = live
      ? await developmentAttachment
      : await chromium.launch({ headless: true });
    let context;
    try {
      context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
      const events = [], failures = [], errors = [], grants = new Map();
      let session = null, permissions = [], originalOperator = false, online = true;
      let identityHandler, dshHandler, wltHandler;
      const contextValue = () => session && "operator:" + encodeURIComponent(session.actorId) + ":" + session.familyId;
      function receipt() {
        if (!session) return { enabled: true, session: null, familyId: null, renewalRequired: false };
        const { familyId, ...value } = session;
        return { enabled: true, session: value, familyId, renewalRequired: false };
      }
      const control = {
        events, errors,
        setSession(value, nextPermissions = [], original = false) { session = value; permissions = nextPermissions; originalOperator = original; },
        online(value) { online = value; },
        onIdentity(handler) { identityHandler = handler; },
        onDsh(handler) { dshHandler = handler; },
        onWlt(handler) { wltHandler = handler; },
        async page() {
          const page = await context.newPage();
          page.on("pageerror", error => errors.push(error.message));
          return page;
        },
        assertClean() { assert.deepEqual(failures, []); assert.deepEqual(errors, []); assert.deepEqual(events.filter(event => event.owner === "relay"), []); },
      };
      await context.route("**/*", async route => {
        try {
          const req = route.request(), url = new URL(req.url()), method = req.method();
          if (url.origin === operatorOrigin) {
            // Native Next development stack symbolication is not an owner relay.
            if (method === "POST" && url.pathname === "/__nextjs_original-stack-frames" && !url.search) return await route.continue();
            if (url.pathname.startsWith("/api/") || method !== "GET" && method !== "HEAD") {
              events.push({ owner: "relay", method, path: url.pathname });
              return await route.abort();
            }
            return await route.continue();
          }
          const owner = url.origin === identityOrigin ? "identity" : url.origin === dshOrigin ? "dsh" : url.origin === wltOrigin ? "wlt" : null;
          if (!owner) { failures.push("Unexpected destination: " + url.origin); return await route.abort(); }
          const headers = await req.allHeaders();
          const cors = {
            "Cache-Control": "no-store", "Access-Control-Allow-Origin": operatorOrigin,
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Headers": "content-type,x-bthwani-session,x-session-context,x-bthwani-owner-operation,authorization",
            "Access-Control-Allow-Methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
          };
          if (method === "OPTIONS") return await route.fulfill({ status: 204, headers: cors });
          const send = (body, status = 200, extra = {}) => route.fulfill({
            status, headers: { ...cors, ...extra }, ...(status === 204 ? {} : { contentType: "application/json", body: JSON.stringify(body) }),
          });
          const event = { owner, method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body: req.postData() ? req.postDataJSON() : null };
          events.push(event);
          if (owner === "identity") {
            assert.equal(headers.origin, operatorOrigin);
            assert.equal(headers.authorization, undefined);
            if (!online) return await send({ error: "OWNER_UNAVAILABLE" }, 503);
            if (identityHandler && await identityHandler(event, send)) return;
            if (url.pathname === "/v1/browser/sessions/current") {
              if (method === "GET") return await send(receipt());
              if (method === "DELETE") {
                if (!session || headers["x-session-context"] !== contextValue()) return await send({ error: "SESSION_CONTEXT_CHANGED" }, 409);
                session = null;
                return await send(null, 204);
              }
            }
            if (!session || headers["x-session-context"] !== contextValue()) return await send({ error: "SESSION_CONTEXT_CHANGED" }, 409);
            if (url.pathname === "/v1/browser/operators/me/access") {
              const { familyId, ...value } = session;
              return await send({ session: value, familyId, grants: permissions, originalOperator });
            }
            if (url.pathname === "/v1/browser/sessions/owner-grant") {
              const operation = headers["x-bthwani-owner-operation"];
              assert.ok(typeof operation === "string" && operation.length > 0);
              const grant = randomBytes(68).toString("base64url");
              grants.set(grant, { operation, family: contextValue() });
              return await send({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
            }
          } else {
            assert.equal(headers.cookie, undefined);
            assert.equal(headers.origin, operatorOrigin);
            const grant = grants.get(headers.authorization?.slice(7));
            if (headers.authorization) {
              assert.ok(headers.authorization.startsWith("Bearer ") && grant);
              assert.equal(grant.family, contextValue());
              grants.delete(headers.authorization.slice(7));
              event.operation = grant.operation;
            } else assert.ok(owner === "dsh" && url.pathname.startsWith("/v1/public/"), "private owner request lacked operation grant");
            const handler = owner === "dsh" ? dshHandler : wltHandler;
            if (handler && await handler(event, send)) return;
          }
          failures.push("Unexpected owner request " + owner + " " + method + " " + url.pathname);
          await send({ error: "NOT_FOUND" }, 404);
        } catch (error) {
          failures.push(String(error));
          await route.abort().catch(() => {});
        }
      });
      await run(control);
      control.assertClean();
    } finally {
      try { if (context) await context.close(); }
      finally { if (!live) await browser.close(); }
    }
  };
  // The live path uses the existing app and Chrome; the isolated runner
  // still owns its disposable host, browser and clean environment.
  if (live) return verify();
  const { app, nextCli, mode, env } = operatorInvocation(["--dev"]);
  return withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", "13000"], {
    cwd: app, env: { ...env, BTHWANI_ISOLATED_TEST_MODE: "true", OPERATOR_ENABLE_ISOLATED_PASSKEY: "true",
      OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP: String(bootstrap), OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY: String(recovery) },
  }, "http://127.0.0.1:13000", verify);
}

export async function eventually(condition, description) {
  const deadline = performance.now() + 15000;
  while (!await condition()) {
    assert.ok(performance.now() < deadline, description);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

export async function navigate(page, route) {
  const response = await page.goto(operatorOrigin + route, { waitUntil: "domcontentloaded", timeout: 90000 });
  assert.equal(response?.status(), 200, route);
  assert.match(response.headers()["cache-control"] ?? "", /no-store/);
}

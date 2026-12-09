import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { wltDevelopmentBrowserOrigin } from "@bthwani/wlt";
import { matchesOperatorRoute, operatorRoutePatterns } from "../src/features/navigation/operator-routes.ts";
import { buildOperatorCsp, isAdmittedOperatorPath, loadIsolatedOperatorEnv, operatorSecurityHeaders } from "../vite.config.ts";

test("Operator HTML, CSS entry and initial appearance agree before preference restoration", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const entry = readFileSync(new URL("../app/main.tsx", import.meta.url), "utf8");
  const provider = readFileSync(new URL("../src/providers/operator-appearance-provider.tsx", import.meta.url), "utf8");
  assert.match(html, /<html lang="ar" dir="rtl" data-theme="light">/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.match(entry, /import "@bthwani\/design-system\/theme\.css"/);
  assert.match(entry, /import "\.\.\/src\/components\/operator-ui\.css"/);
  assert.match(provider, /useState\(false\)/);
  assert.match(provider, /useLayoutEffect\(\(\) => \{\s*document\.documentElement\.dataset\.theme = themeName;/);
});

test("Operator source contains zero Ant Design or Next.js runtime imports", () => {
  const roots = ["../app/", "../src/"].map(path => fileURLToPath(new URL(path, import.meta.url)));
  const retired = /^(?:antd(?:\/|$)|@ant-design\/|@rc-component\/|@next\/|next(?:\/|$))/;
  let scanned = 0;
  for (const file of roots.flatMap(root => readdirSync(root, { recursive: true, withFileTypes: true }))) {
    if (!file.isFile() || !/\.(?:tsx?|mjs)$/.test(file.name) || /(?:^|[\\/])(?:node_modules|dist|coverage)(?:[\\/]|$)/.test(file.parentPath)) continue;
    const path = join(file.parentPath, file.name);
    scanned++;
    const ast = parse(readFileSync(path, "utf8"), { sourceType: "module", plugins: ["typescript", "jsx"] });
    for (const directive of ast.program.directives) {
      if (directive.value.value === "use client") {
        assert.fail(`Retired Next.js directive "use client" in ${path}`);
      }
    }
    for (const node of ast.program.body) {
      if (node.type === "ImportDeclaration" && retired.test(node.source.value)) {
        assert.fail(`Retired renderer import ${node.source.value} in ${path}`);
      }
    }
  }
  assert.ok(scanned > 40, "expected full Operator source scan");
});

test("Operator single route owner enforces case-sensitive matching and denies unknown files or APIs", () => {
  assert.ok(operatorRoutePatterns.length >= 30);
  for (const valid of ["/", "/workspace", "/operations/order-123", "/finance/merchant-store-commissions"]) {
    assert.equal(matchesOperatorRoute(valid), true, valid);
    assert.equal(isAdmittedOperatorPath(valid, true), true, `dev ${valid}`);
    assert.equal(isAdmittedOperatorPath(valid, false), true, `prod ${valid}`);
  }
  for (const denied of [
    "/WORKSPACE",
    "/Access",
    "/api",
    "/api/auth/session",
    "/not-a-real-file-audit.js",
    "/not-a-real-route-audit",
    "/health",
  ]) {
    assert.equal(matchesOperatorRoute(denied), false, denied);
    assert.equal(isAdmittedOperatorPath(denied, true), false, `dev ${denied}`);
    assert.equal(isAdmittedOperatorPath(denied, false), false, `prod ${denied}`);
  }
});

test("Operator Vite security headers and CSP remain strict and fail-closed in production", () => {
  const prodHeaders = operatorSecurityHeaders(false);
  const devHeaders = operatorSecurityHeaders(true);
  for (const headers of [prodHeaders, devHeaders]) {
    assert.equal(headers["X-Frame-Options"], "DENY");
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    assert.equal(headers["Referrer-Policy"], "no-referrer");
    assert.equal(headers["Cache-Control"], "private, no-store");
    assert.match(headers["Permissions-Policy"], /camera=\(\), microphone=\(\), geolocation=\(\), payment=\(\)/);
  }
  const prodCsp = buildOperatorCsp(false);
  assert.match(prodCsp, /script-src 'self';/);
  assert.doesNotMatch(prodCsp, /script-src[^;]*(?:unsafe-inline|unsafe-eval)/);
  assert.match(prodCsp, /connect-src 'self';/);
  assert.match(prodCsp, /frame-ancestors 'none'/);
  assert.match(prodCsp, /upgrade-insecure-requests/);

  const devNonce = Buffer.from("0123456789abcdef").toString("base64");
  const devCsp = buildOperatorCsp(true, devNonce);
  assert.deepEqual(devCsp.split(";").map(directive => directive.trim()).filter(directive => directive.startsWith("script-src ")), [`script-src 'self' 'nonce-${devNonce}'`]);
  assert.doesNotMatch(devCsp, /script-src[^;]*(?:unsafe-inline|unsafe-eval|strict-dynamic)/);
  for (const origin of [identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, wltDevelopmentBrowserOrigin]) {
    assert.ok(devCsp.includes(origin), `Development CSP missing canonical owner origin ${origin}`);
  }
});

test("Operator isolated env loader reads only the 4 non-secret flags and respects process.env precedence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "operator-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, ".env.local"), [
    "BTHWANI_ISOLATED_TEST_MODE=true",
    "OPERATOR_ENABLE_ISOLATED_PASSKEY=true",
    "OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP=true",
    "OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY=false",
    "UNRELATED_SECRET=must-not-leak",
  ].join("\n"));
  const loaded = loadIsolatedOperatorEnv("development", dir, {
    NODE_ENV: "development",
    OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY: "true",
  });
  assert.equal(loaded.NODE_ENV, "development");
  assert.equal(loaded.BTHWANI_ISOLATED_TEST_MODE, "true");
  assert.equal(loaded.OPERATOR_ENABLE_ISOLATED_PASSKEY, "true");
  assert.equal(loaded.OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP, "true");
  assert.equal(loaded.OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY, "true");
  assert.equal("UNRELATED_SECRET" in loaded, false);
});

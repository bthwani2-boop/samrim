#!/usr/bin/env node
// Operator real-route CSP/SSR smoke. Default: production Next build; --dev: isolated Next development host.
// No provider credentials, external network, user records, or application services.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertHtmlDocument, bodyText } from "./operator-ssr-document.mjs";
import { attr, child, elements, htmlElement, isExecutableScriptEntry, scriptKind } from "./web-document.mjs";
import { mimeEssence, requestWebHttp } from "./web-http.mjs";
import { assertNoWebEnvironmentFiles, isolatedWebEnvironment } from "./web-smoke-environment.mjs";


// The OS owns endpoint admission. The probe never accepts or sends an HTTP request
// to an existing listener, and closes only its own disposable socket.
export async function availableLoopbackPort(port) {
  const socket = createServer(connection => connection.destroy());
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen({ port, host: "127.0.0.1", exclusive: true }, resolve);
  });
  try {
    const address = socket.address();
    assert.ok(address && typeof address !== "string");
    return address.port;
  } finally {
    await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  }
}

function operatorHostPort(base, readinessPath) {
  const url = new URL(base);
  assert.ok(url.origin === base && url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port,
    "Operator host requires a canonical explicit loopback HTTP endpoint");
  assert.ok(typeof readinessPath === "string" && /^\/(?!\/)[^\\#]*$/u.test(readinessPath),
    "Operator readiness requires a local request path");
  return Number(url.port);
}

async function requireUnoccupiedLoopback(port, phase) {
  try { await availableLoopbackPort(port); }
  catch (error) { throw new Error("Operator " + phase + ": loopback endpoint already in use or unavailable", { cause: error }); }
}

// Independent exact contract for the currently admitted Operator proxy policy.
// HTTP fields must be ASCII: Unicode trimming can admit a browser-ignored directive.
function asciiField(value, message) {
  assert.ok(value && !/[^\t\x20-\x7e]/u.test(value), message);
  return value;
}

export function assertOperatorPolicy(response, route, development) {
  const policy = asciiField(response.headers.get("content-security-policy"), route + ": expected ASCII CSP");
  assert.ok(!policy.includes(","), route + ": expected one enforced CSP");
  assert.equal(response.headers.get("content-security-policy-report-only"), null, route + ": unexpected report-only CSP");
  const directives = new Map();
  for (const entry of policy.split(";")) {
    const [rawName, ...values] = entry.split(/[\t ]+/u).filter(Boolean);
    if (!rawName) continue;
    const name = rawName.toLowerCase();
    assert.ok(!directives.has(name), route + ": duplicate CSP directive " + name);
    directives.set(name, values);
  }
  const nonceTokens = (directives.get("script-src") ?? []).filter(value => value.startsWith("'nonce-"));
  assert.equal(nonceTokens.length, 1, route + ": expected exactly one script nonce");
  const nonce = /^'nonce-([A-Za-z0-9+/]+={0,2})'$/u.exec(nonceTokens[0])?.[1];
  assert.ok(nonce && Buffer.from(nonce, "base64").length >= 16 &&
    Buffer.from(nonce, "base64").toString("base64") === nonce, route + ": malformed or short nonce");
  const expected = new Map([
    ["default-src", ["'self'"]],
    ["script-src", ["'self'", nonceTokens[0], "'strict-dynamic'", ...(development ? ["'unsafe-eval'"] : [])]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", ["'self'", "data:", "blob:"]],
    ["font-src", ["'self'", "data:"]],
    ["connect-src", ["'self'", ...(development ? [
      "ws:", "http://identity.bthwani.localhost:3211", "http://dsh.bthwani.localhost:3212",
      "http://wlt.bthwani.localhost:3213",
    ] : [])]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", ["'none'"]],
    ["frame-src", ["'none'"]],
    ...(!development ? [["upgrade-insecure-requests", []]] : []),
  ]);
  assert.equal(directives.size, expected.size, route + ": unexpected or missing CSP directives");
  for (const [name, values] of expected) {
    const actual = directives.get(name);
    const distinct = new Set(actual);
    assert.ok(actual?.length === values.length && distinct.size === values.length &&
      values.every(value => distinct.has(value)), route + ": CSP directive " + name);
  }
  // Next's dynamic 404 adds stricter revalidation directives.
  const cache = asciiField(response.headers.get("cache-control"), route + ": expected ASCII Cache-Control")
    .split(",").map(value => value.trim().toLowerCase());
  const distinctCache = new Set(cache);
  const admitted = new Set(["no-store", "private", "max-age=0", "must-revalidate", "no-cache"]);
  assert.ok(distinctCache.has("no-store") && (development || distinctCache.has("private")) &&
    distinctCache.size === cache.length && cache.every(value => admitted.has(value)),
  route + ": nonce response must not be cached " + JSON.stringify(cache));
  return nonce;
}

export function assertOperatorDocument(html, { route, body, expectedStatus, nonce }) {
  const doc = assertHtmlDocument(html, { route, body });
  const head = child(doc, "head");
  const robots = [...elements(head)].filter(node => htmlElement(node, "meta") &&
    attr(node, "name")?.toLowerCase() === "robots");
  assert.ok(robots.length > 0 && robots.every(node => {
    const tokens = (attr(node, "content") ?? "").toLowerCase().split(/[,\s]+/);
    return tokens.includes("noindex") && !tokens.includes("index") && !tokens.includes("all");
  }),
  route + ": missing exact noindex metadata " + JSON.stringify(robots.map(node => attr(node, "content"))));
  const scripts = [...elements(doc)].filter(node => htmlElement(node, "script") && scriptKind(node));
  assert.ok(scripts.some(script => isExecutableScriptEntry(script)), route + ": no executable SSR scripts");
  for (const script of scripts) {
    assert.equal(attr(script, "nonce"), nonce, route + ": SSR script nonce mismatch");
  }
  if (expectedStatus === 404) {
    assert.ok([...elements(child(doc, "body"))].some(node => htmlElement(node, "a") &&
      attr(node, "href") === "/" && bodyText(node).trim() === "العودة إلى لوحة المشغّل"),
    route + ": missing safe Arabic recovery link");
  }
}

async function verifyResponse(response, route, expectedStatus, body, development, seenNonces) {
  assert.equal(response.status, expectedStatus, route + ": wrong status");
  assert.equal(mimeEssence(response), "text/html", route + ": not HTML");
  for (const [name, value] of [
    ["x-frame-options", "DENY"], ["x-content-type-options", "nosniff"],
    ["referrer-policy", "strict-origin-when-cross-origin"],
    ["permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()"],
    ["x-powered-by", null],
  ]) assert.equal(response.headers.get(name), value, route + ": header " + name);
  const nonce = assertOperatorPolicy(response, route, development);
  assert.ok(!seenNonces.has(nonce), route + ": repeated response nonce");
  seenNonces.add(nonce);
  assertOperatorDocument(await response.text(), { route, body, expectedStatus, nonce });
  return nonce;
}

export function operatorInvocation(args, app = fileURLToPath(new URL("../../apps/control-panel/", import.meta.url))) {
  assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--dev"),
    "Use no arguments for the production build or --dev for the development host");
  const development = args[0] === "--dev";
  const directory = path.resolve(app);

  assertNoWebEnvironmentFiles(directory);
  const nextCli = path.join(directory, "node_modules", "next", "dist", "bin", "next");
  assert.ok(existsSync(nextCli), "Install the existing frozen workspace dependencies first");
  if (!development) {
    assert.ok(existsSync(path.join(directory, ".next", "BUILD_ID")),
      "Run pnpm --dir apps/control-panel build before the production HTTP smoke");
  }

  const mode = development ? "dev" : "start";
  return { development, app: directory, nextCli, mode,
    env: isolatedWebEnvironment(process.env, development ? "development" : "production") };
}

// Own exactly the disposable child started here. A successful verification
// requires a live host throughout the callback and confirmed graceful closure.
export async function withOperatorHost(executable, args, { cwd, env, readinessPath = "/" }, base, verify) {
  const port = operatorHostPort(base, readinessPath);
  // An existing live or foreign host must not receive disposable test traffic.
  // A later bind race still belongs to the native child: its successful bind
  // and Next readiness output are required before the callback.
  await requireUnoccupiedLoopback(port, "startup");
  const server = spawn(executable, args, {
    cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let childError, output = "", closed = false, exited = false;
  const completion = new Promise(resolve => server.once("close", () => {
    closed = true;
    resolve();
  }));
  server.once("exit", () => { exited = true; });
  server.on("error", cause => { childError = cause; });
  const collect = data => { output = (output + data).slice(-3000); };
  server.stdout.on("data", collect);
  server.stderr.on("data", collect);
  const stopped = () => closed || exited || server.exitCode !== null || server.signalCode !== null;
  const diagnostic = () => childError?.message ?? ("exit=" + server.exitCode + " signal=" + server.signalCode + " " + output);
  const waitForClose = async () => {
    if (closed) return true;
    let timer;
    try {
      return await Promise.race([
        completion.then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  const failures = [];
  let verified;
  try {
    const expires = performance.now() + 30000;
    let ready = false;
    while (performance.now() < expires) {
      if (childError || stopped()) throw new Error("Operator host exited before readiness: " + diagnostic());
      // Never probe HTTP before the native host reports that it has bound.
      if (/Ready in\b/i.test(output)) {
        try {
          const remaining = Math.max(1, Math.ceil(expires - performance.now()));
          const response = await requestWebHttp(base + readinessPath, { signal: AbortSignal.timeout(Math.min(2500, remaining)) });
          await response.arrayBuffer();
          ready = response.status === 200 && performance.now() < expires;
          if (ready) break;
        } catch { /* The owned listener may not yet serve its document. */ }
      }
      await delay(Math.min(250, Math.max(0, expires - performance.now())));
    }
    assert.ok(ready && !stopped() && !childError, "Operator host readiness timed out: " + diagnostic());
    verified = await verify();
    if (stopped() || childError) throw new Error("Operator host exited during verification: " + diagnostic());
  } catch (error) { failures.push(error); }
  try {
    const signalSent = !stopped() && server.kill("SIGTERM");
    if (!await waitForClose()) {
      // Forced cleanup belongs only to this child and can never certify it.
      if (!stopped()) server.kill("SIGKILL");
      const confirmed = await waitForClose();
      throw new Error("Operator host did not confirm graceful shutdown; forced cleanup " +
        (confirmed ? "confirmed" : "unconfirmed") + ": " + diagnostic());
    }
    if (failures.length === 0 && (!signalSent || childError ||
      !(server.exitCode === 0 || server.exitCode === 143 || server.signalCode === "SIGTERM"))) {
      throw new Error("Operator host did not complete normal shutdown: " + diagnostic());
    }
  } catch (error) { failures.push(error); }
  // Child-process closure does not by itself prove listener closure,
  // especially when a native launcher has descendants on Windows.
  try { await requireUnoccupiedLoopback(port, "shutdown"); }
  catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Operator verification and cleanup failed");
  return verified;
}


async function main(args) {
  const { development, app, nextCli, mode, env } = operatorInvocation(args);
  const port = await availableLoopbackPort(0);
  const base = "http://127.0.0.1:" + port;
  const receipt = await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", String(port)],
    { cwd: app, env }, base, async () => {
    const routes = [
      ["/", 200, "دخول المشغّل"],
      ["/workspace", 200, "الوصول إلى هذه المساحة غير متاح"],
      ["/health", 404, "الصفحة غير موجودة"],
      ["/lab", 404, "الصفحة غير موجودة"],
      ["/nonexistent-operator-route", 404, "الصفحة غير موجودة"],
    ];
    const seenNonces = new Set();
    for (const [route, expectedStatus, visibleText] of routes) {
      await verifyResponse(await requestWebHttp(base + route, {
        signal: AbortSignal.timeout(7000),
      }), route, expectedStatus, visibleText, development, seenNonces);
    }
    await verifyResponse(await requestWebHttp(base + "/", { signal: AbortSignal.timeout(7000) }),
      "/ repeated", 200, routes[0][2], development, seenNonces);
    const forged = await requestWebHttp(base + "/workspace", {
      signal: AbortSignal.timeout(7000),
      headers: { "x-nonce": "attacker-controlled", "Content-Security-Policy": "script-src 'unsafe-inline'" },
    });
    const forgedNonce = await verifyResponse(forged, "/workspace forged request", 200, routes[1][2], development, seenNonces);
    assert.notEqual(forgedNonce, "attacker-controlled", "client-supplied nonce was accepted");
    return "OPERATOR_" + (development ? "DEVELOPMENT" : "PRODUCTION") + "_HTTP_SMOKE_PASS routes=" + routes.length +
      " nonce_unique=" + seenNonces.size + " forged_header_rejected=true script_csp=enforced unsafe_eval=" +
      (development ? "development_only" : "disabled") + " style_inline_exception=true browser_hydration=NOT_RUN";
  });
  // A receipt is publishable only after the owned host confirms closure.
  console.log(receipt);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  await main(process.argv.slice(2));

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assertOperatorDocument, assertOperatorPolicy, availableLoopbackPort, operatorInvocation, withOperatorHost } from "./verify-operator-http.mjs";
import { requestWebHttp } from "./web-http.mjs";
import { isolatedWebEnvironment } from "./web-smoke-environment.mjs";

const nonce = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
const route = "/";
const policy = development => [
  "default-src 'self'",
  development ? "script-src 'self' 'nonce-" + nonce + "'" : "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
  "connect-src 'self'" + (development ? " ws: http://identity.bthwani.localhost:3211 http://dsh.bthwani.localhost:3212 http://wlt.bthwani.localhost:3213" : ""),
  "object-src 'none'", "base-uri 'self'",
  "form-action 'self'", "frame-ancestors 'none'", "frame-src 'none'",
  ...(!development ? ["upgrade-insecure-requests"] : []),
].join("; ");
const response = (value, cache = "private, no-store", extra = {}) => new Response(null, {
  headers: { "content-security-policy": value, "cache-control": cache, ...extra },
});

test("exact independent production and development policy admits canonical Vite CSR CSP", () => {
  assert.equal(assertOperatorPolicy(response(policy(false)), route, false), null);
  assert.equal(assertOperatorPolicy(response(policy(true)), route, true), nonce);
  assert.equal(assertOperatorPolicy(response(policy(false).split("; ").reverse().join("; ")), route, false), null);
});

test("development admits exactly the three documented owner destinations and never extends production", () => {
  const good = policy(true);
  for (const owner of ["http://identity.bthwani.localhost:3211",
    "http://dsh.bthwani.localhost:3212", "http://wlt.bthwani.localhost:3213"]) {
    for (const invalid of [
      good.replace(" " + owner, ""),
      good.replace(owner, owner.replace(/:\d+$/, ":*")),
      good.replace(owner, owner.replace(".localhost", ".localhost.invalid")),
      good.replace(owner, "http://*.bthwani.localhost:*"),
      good.replace(owner, "http:"),
      good.replace(owner, owner + " " + owner),
    ]) assert.throws(() => assertOperatorPolicy(response(invalid), route, true), /CSP directive connect-src/);
    assert.throws(() => assertOperatorPolicy(response(policy(false).replace("connect-src 'self'",
      "connect-src 'self' " + owner)), route, false), /CSP directive connect-src/);
  }
  assert.throws(() => assertOperatorPolicy(response(good.replace("connect-src 'self'",
    "connect-src 'self' http://foreign.invalid")), route, true), /CSP directive connect-src/);
});

test("rejects weakened, duplicate, overriding and multiple CSP policies", () => {
  const prod = policy(false);
  const dev = policy(true);
  for (const value of [
    prod.replace("connect-src 'self'", "connect-src 'self' *"),
    "frame-ancestors *; " + prod,
    prod + "; script-src-elem *",
    prod + "; script-src-attr 'unsafe-inline'",
    prod.replace("frame-src 'none'", "frame-src *"),
    prod.replace("img-src 'self' data: blob:", "img-src *"),
    prod.replace("object-src 'none'", "object-src 'none' *"),
    prod.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"),
    prod.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'"),
    prod.replace("script-src 'self'", "script-src 'self' 'nonce-" + nonce + "'"),
    prod.replace("upgrade-insecure-requests", "unknown-directive"),
    prod.replace("frame-src 'none'; ", ""),
    prod + ", " + prod,
    "",
  ]) assert.throws(() => assertOperatorPolicy(response(value), route, false), undefined, value);
  for (const value of [
    dev.replace("'nonce-" + nonce + "'", "'unsafe-inline'"),
    dev.replace("'nonce-" + nonce + "'", "'nonce-" + nonce + "' 'unsafe-eval'"),
    dev.replace("'nonce-" + nonce + "'", "'nonce-" + nonce + "' 'nonce-" + nonce + "'"),
    dev.replace(nonce, "YQ=="),
    dev.replace(nonce, "not_base64"),
  ]) assert.throws(() => assertOperatorPolicy(response(value), route, true), undefined, value);
  assert.equal(assertOperatorPolicy(response(prod, "private, no-cache, no-store, max-age=0, must-revalidate"), route, false), null);
  for (const cache of ["public, no-store", "private", "no-store", "private, no-store, max-age=3600",
    "private, no-store, no-store", "private, no-store, s-maxage=0", "private, no-store=1"]) {
    assert.throws(() => assertOperatorPolicy(response(prod, cache), route, false));
  }
  assert.throws(() => assertOperatorPolicy(response(prod, "private, no-store", {
    "content-security-policy-report-only": prod,
  }), route, false));
  assert.throws(() => assertOperatorPolicy(response(dev), route, false));
  assert.throws(() => assertOperatorPolicy(response(prod), route, true));
  assert.equal(assertOperatorPolicy(response(prod + ";"), route, false), null);
  assert.throws(() => assertOperatorPolicy(response(prod.replace(/script-src [^;]+; /, "")), route, false));
  assert.throws(() => assertOperatorPolicy(new Response(null, { headers: { "content-security-policy": prod } }), route, false));
});

test("rejects non-ASCII whitespace that changes the actual browser policy", () => {
  const good = policy(false);
  for (const space of ["\u00a0", "\u0085"]) {
    assert.throws(() => assertOperatorPolicy(response(good.replace("; frame-ancestors", ";" + space + "frame-ancestors")), route, false));
    assert.throws(() => assertOperatorPolicy(response(good.replace("frame-ancestors 'none'", "frame-ancestors 'none'" + space)), route, false));
    assert.throws(() => assertOperatorPolicy(response(good, "private, " + space + "no-store"), route, false));
  }
});

test("accepts ASCII HTTP whitespace and reordered sources without weakening the policy", () => {
  const good = policy(false);
  const reordered = good.replace("img-src 'self' data: blob:", "IMG-SRC blob:\tdata:  'self'").replaceAll("; ", ";\t");
  assert.equal(assertOperatorPolicy(response(reordered, "NO-STORE,\tPRIVATE"), route, false), null);
  assert.throws(() => assertOperatorPolicy(response(good.replace("data: blob:", "data: data:")), route, false));
});

const devScript = '<script type="module" nonce="' + nonce + '" src="/app/main.tsx"></script>';
const prodScript = '<script type="module" src="/assets/index-abc.js"></script>';
const robots = '<meta name="robots" content="noindex, nofollow">';
const html = (content, head = robots, attrs = 'lang="ar" dir="rtl"') =>
  '<html ' + attrs + '><head><title>بثواني — لوحة المشغّل</title>' + head + '</head><body>' + content + '</body></html>';

test("actual executable scripts, #root mount and Arabic RTL establish Vite CSR document proof", () => {
  assert.doesNotThrow(() => assertOperatorDocument(html('<div id="root"></div>' + prodScript), { route, development: false }));
  assert.doesNotThrow(() => assertOperatorDocument(html('<div id="root"></div>' + devScript), { route, nonce, development: true }));
  assert.doesNotThrow(() => assertOperatorDocument(html('<div id="root"></div>' + prodScript, robots + '<meta name="robots" content="noindex">'), { route, development: false }));
  for (const markup of [
    html('<div id="other"></div>' + prodScript),
    html('<div id="root"></div>'),
    html('<div id="root"></div><!--' + prodScript + '-->'),
    html('<div id="root"></div><template>' + prodScript + '</template>'),
    html('<div id="root"></div><script type="application/json">{}</script>'),
    html('<div id="root"></div>' + prodScript, '<meta name="robots" content="noindexfake">'),
    html('<div id="root"></div>' + prodScript, '<meta name="robots">'),
    html('<div id="root"></div>' + prodScript, '<!--' + robots + '-->'),
    html('<div id="root"></div>' + prodScript, robots + '<meta name="robots" content="index">'),
    html('<div id="root"></div>' + prodScript, '<meta name="robots" content="noindex,all">'),
    html('<div id="root"></div>' + prodScript, robots, 'lang="ar" dir="ltr"'),
    html('<div id="root"></div><script type="module" nonce="__BTHWANI_CSP_NONCE__" src="/app/main.tsx"></script>'),
  ]) assert.throws(() => assertOperatorDocument(markup, { route, development: false }), undefined, markup);
  for (const markup of [
    html('<div id="root"></div>' + devScript + '<script src="/other.js"></script>'),
    html('<div id="root"></div>' + devScript.replace(nonce, "wrong")),
  ]) assert.throws(() => assertOperatorDocument(markup, { route, nonce, development: true }), undefined, markup);
});

test("operator document requires a script entry that can execute in a modern browser", () => {
  const tag = (attributes, source = "") => '<script nonce="' + nonce + '" ' + attributes + '>' + source + '</script>';
  for (const inert of [
    tag('nomodule src="/legacy.js"'),
    tag(''),
    tag('', ' \t\n'),
    tag('src=""', 'start()'),
    tag('src=" \t"'),
    tag('for="window" event="onclick"', 'start()'),
  ]) assert.throws(() => assertOperatorDocument(html('<div id="root"></div>' + inert), { route, nonce, development: true }), /no executable CSR scripts/, inert);
  for (const active of [
    devScript, tag('type="module" nomodule src="/modern.js"'), tag('', 'start()'),
    tag('type="text/javascript" language="unknown"', 'start()'),
  ]) assert.doesNotThrow(() => assertOperatorDocument(html('<div id="root"></div>' + active), { route, nonce, development: true }), active);
});

test("native invocation admits only isolated development and production preview inputs", (t) => {
  const app = mkdtempSync(join(tmpdir(), "operator-invocation-"));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  assert.throws(() => operatorInvocation(["--unknown"], app), /Use no arguments/);
  assert.throws(() => operatorInvocation(["--dev"], app), /frozen workspace dependencies/);

  const viteCli = join(app, "node_modules", "vite", "bin", "vite.js");
  mkdirSync(dirname(viteCli), { recursive: true });
  writeFileSync(viteCli, "");
  const development = operatorInvocation(["--dev"], app);
  assert.equal(development.app, app);
  assert.equal(development.viteCli, viteCli);
  assert.equal(development.mode, "dev");
  assert.equal(development.env.NODE_ENV, "development");
  assert.equal(development.development, true);

  assert.throws(() => operatorInvocation([], app), /production HTTP smoke/);
  mkdirSync(join(app, "dist"));
  writeFileSync(join(app, "dist", "index.html"), "<!doctype html>");
  const production = operatorInvocation([], app);
  assert.equal(production.mode, "preview");
  assert.equal(production.env.NODE_ENV, "production");
  assert.equal(production.development, false);

  writeFileSync(join(app, ".env.local"), "");
  assert.throws(() => operatorInvocation(["--dev"], app), /Owner-connected environment file/);
  assert.throws(() => operatorInvocation([], app), /Owner-connected environment file/);
});

test("real child startup failure is rejected and closed", async () => {
  const base = "http://127.0.0.1:" + await availableLoopbackPort(0);
  const options = { cwd: process.cwd(), env: isolatedWebEnvironment() };
  const verify = () => assert.fail("failed child must never enter verification");
  await assert.rejects(() => withOperatorHost(process.execPath, ["-e", "console.error('fixture startup rejected');process.exit(7)"],
    options, base, verify), /fixture startup rejected/);
  await assert.rejects(() => withOperatorHost(process.execPath + ".nonexistent", [],
    options, base, verify), /ENOENT/);
});

test("an Operator host that exits during verification cannot pass", { timeout: 15000 }, async () => {
  const port = await availableLoopbackPort(0);
  const base = "http://127.0.0.1:" + port;
  const fixture = [
    "const http = require('node:http');",
    "http.createServer((req,res) => {",
    "  if (req.url === '/exit') process.exit(17);",
    "  res.end(String(process.pid));",
    "}).listen(Number(process.argv[1]), '127.0.0.1', () => console.log('Ready in 1ms'));",
  ].join("\n");
  await assert.rejects(() => withOperatorHost(process.execPath, ["-e", fixture, String(port)],
    { cwd: process.cwd(), env: isolatedWebEnvironment() }, base, async () => {
      const pid = Number(await (await requestWebHttp(base)).text());
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      await assert.rejects(() => requestWebHttp(base + "/exit"));
      const deadline = Date.now() + 5000;
      for (;;) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
          break;
        }
        assert.ok(Date.now() < deadline, "Fixture child failed to exit");
        await delay(20);
      }
      await delay(50);
    }), /exited during verification/);
});

const healthyHostFixture = "require('node:http').createServer((req,res)=>res.end('healthy')).listen(Number(process.argv[1]),'127.0.0.1',()=>console.log(String.fromCharCode(27)+'[32mLocal:'+String.fromCharCode(27)+'[0m   '+String.fromCharCode(27)+'[36mhttp://127.0.0.1:'+process.argv[1]+'/'+String.fromCharCode(27)+'[0m'))";

test("live child verification succeeds only after its owned host closes", { timeout: 15000 }, async () => {
  const port = await availableLoopbackPort(0);
  const base = "http://127.0.0.1:" + port;
  const fixture = healthyHostFixture;
  const receipt = await withOperatorHost(process.execPath, ["-e", fixture, String(port)],
    { cwd: process.cwd(), env: isolatedWebEnvironment() }, base, async () => {
      assert.equal(await (await requestWebHttp(base)).text(), "healthy");
      return "verified routes";
    });
  await assert.rejects(() => requestWebHttp(base, { signal: AbortSignal.timeout(1000) }));
  assert.equal(receipt, "verified routes");
});

test("callback failure remains the original failure after clean host closure", { timeout: 15000 }, async () => {
  const port = await availableLoopbackPort(0);
  const base = "http://127.0.0.1:" + port;
  const fixture = healthyHostFixture;
  const original = new Error("fixture verification failed");
  await assert.rejects(() => withOperatorHost(process.execPath, ["-e", fixture, String(port)],
    { cwd: process.cwd(), env: isolatedWebEnvironment() }, base, async () => { throw original; }),
    error => error === original);
  await assert.rejects(() => requestWebHttp(base, { signal: AbortSignal.timeout(1000) }));
});

test("native shutdown retains verification failure and confirms owned child closure",
  { timeout: 15000 }, async () => {
    const port = await availableLoopbackPort(0);
    const base = "http://127.0.0.1:" + port;
    const fixture = "process.on('SIGTERM',()=>{});" + healthyHostFixture;
    const original = new Error("fixture verification failed");
    await assert.rejects(() => withOperatorHost(process.execPath, ["-e", fixture, String(port)],
      { cwd: process.cwd(), env: isolatedWebEnvironment() }, base, async () => { throw original; }),
      error => process.platform === "win32" ? error === original :
        error instanceof AggregateError && error.errors[0] === original &&
        /forced cleanup confirmed/.test(error.errors[1].message));
    await assert.rejects(() => requestWebHttp(base, { signal: AbortSignal.timeout(1000) }));
  });

test("occupied loopback endpoint cannot admit a disposable Operator host", { timeout: 15000 }, async () => {
  const foreign = createServer((_request,response) => response.end("foreign"));
  await new Promise((resolve,reject) => { foreign.once("error",reject); foreign.listen(0,"127.0.0.1",resolve); });
  const base = "http://127.0.0.1:" + foreign.address().port;
  const fixture = "console.log(\"Ready in 1ms\");setInterval(()=>{},1000)";
  let verified = false;
  try {
    await assert.rejects(() => withOperatorHost(process.execPath, ["-e",fixture],
      {cwd:process.cwd(),env:isolatedWebEnvironment()},base,async()=>{verified=true;return "foreign receipt";}), /loopback endpoint already in use/);
    assert.equal(verified,false);
    assert.equal(await (await requestWebHttp(base)).text(),"foreign");
  } finally { await new Promise(resolve=>foreign.close(resolve)); }
});

test("host admission rejects ambiguous or nonlocal endpoint before spawn", async () => {
  const verify = () => assert.fail("invalid endpoint must never enter verification");
  const options = {cwd:process.cwd(),env:isolatedWebEnvironment()};
  for (const base of ["http://localhost:13000","http://127.0.0.1","http://127.0.0.1:13000/","http://127.0.0.1:13000?other","https://127.0.0.1:13000","http://user@127.0.0.1:13000"]) {
    await assert.rejects(() => withOperatorHost(process.execPath,["-e","process.exit(7)"],options,base,verify), /canonical explicit loopback/);
  }
  const base = "http://127.0.0.1:" + await availableLoopbackPort(0);
  for (const readinessPath of ["//foreign","/\\foreign","/path#fragment","outside"]) {
    await assert.rejects(() => withOperatorHost(process.execPath,["-e","process.exit(7)"],{...options,readinessPath},base,verify), /local request path/);
  }
});

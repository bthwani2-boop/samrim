import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { requestWebHttp } from "./web-http.mjs";
import { isolatedWebEnvironment } from "./web-smoke-environment.mjs";
import { assertOperatorDocument, assertOperatorPolicy, availableLoopbackPort, operatorInvocation, withOperatorHost } from "./verify-operator-http.mjs";

const nonce = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
const route = "/";
const body = "دخول المشغّل";
const policy = development => [
  "default-src 'self'",
  "script-src 'self' 'nonce-" + nonce + "' 'strict-dynamic'" + (development ? " 'unsafe-eval'" : ""),
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
  "connect-src 'self'" + (development ? " ws: http://identity.bthwani.localhost:3211 http://dsh.bthwani.localhost:3212 http://wlt.bthwani.localhost:3213" : ""),
  "object-src 'none'", "base-uri 'self'",
  "form-action 'self'", "frame-ancestors 'none'", "frame-src 'none'",
  ...(!development ? ["upgrade-insecure-requests"] : []),
].join("; ");
const response = (value, cache = "private, no-store", extra = {}) => new Response(null, {
  headers: { "content-security-policy": value, "cache-control": cache, ...extra },
});

test("exact independent production and development policy admits one canonical nonce", () => {
  for (const development of [false, true]) {
    assert.equal(assertOperatorPolicy(response(policy(development)), route, development), nonce);
  }
  assert.equal(assertOperatorPolicy(response(policy(false).split("; ").reverse().join("; ")), route, false), nonce);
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
  const good = policy(false);
  for (const value of [
    good.replace("connect-src 'self'", "connect-src 'self' *"),
    "frame-ancestors *; " + good,
    good + "; script-src-elem *",
    good + "; script-src-attr 'unsafe-inline'",
    good.replace("frame-src 'none'", "frame-src *"),
    good.replace("img-src 'self' data: blob:", "img-src *"),
    good.replace("object-src 'none'", "object-src 'none' *"),
    good.replace("'strict-dynamic'", "'strict-dynamic' 'unsafe-inline'"),
    good.replace("'strict-dynamic'", "'strict-dynamic' 'unsafe-eval'"),
    good.replace("'strict-dynamic'", "'strict-dynamic' 'nonce-" + nonce + "'"),
    good.replace(nonce, "YQ=="),
    good.replace(nonce, "not_base64"),
    good.replace("upgrade-insecure-requests", "unknown-directive"),
    good.replace("frame-src 'none'; ", ""),
    good + ", " + good,
    "",
  ]) assert.throws(() => assertOperatorPolicy(response(value), route, false), undefined, value);
  assert.equal(assertOperatorPolicy(response(good, "private, no-cache, no-store, max-age=0, must-revalidate"), route, false), nonce);
  for (const cache of ["public, no-store", "private", "private, no-store, max-age=3600",
    "private, no-store, no-store", "private, no-store, s-maxage=0", "private, no-store=1"]) {
    assert.throws(() => assertOperatorPolicy(response(good, cache), route, false));
  }
  assert.throws(() => assertOperatorPolicy(response(good, "private, no-store", {
    "content-security-policy-report-only": good,
  }), route, false));
  assert.throws(() => assertOperatorPolicy(response(policy(true)), route, false));
  assert.throws(() => assertOperatorPolicy(response(good), route, true));
  assert.equal(assertOperatorPolicy(response(policy(true), "no-store"), route, true), nonce);
  assert.equal(assertOperatorPolicy(response(good + ";"), route, false), nonce);
  assert.throws(() => assertOperatorPolicy(response(good.replace(/script-src [^;]+; /, "")), route, false));
  assert.throws(() => assertOperatorPolicy(new Response(null, { headers: { "content-security-policy": good } }), route, false));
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
  assert.equal(assertOperatorPolicy(response(reordered, "NO-STORE,\tPRIVATE"), route, false), nonce);
  assert.throws(() => assertOperatorPolicy(response(good.replace("data: blob:", "data: data:")), route, false));
});

const script = '<script nonce="' + nonce + '" src="/_next/static/chunk.js"></script>';
const robots = '<meta name="robots" content="noindex,nofollow">';
const html = (content, head = robots, attrs = 'lang="ar" dir="rtl"') =>
  '<html ' + attrs + '><head><title>Operator</title>' + head + '</head><body>' + content + '</body></html>';
const expected = { route, body, expectedStatus: 200, nonce };

test("actual executable elements and rendered product text establish SSR proof", () => {
  assert.doesNotThrow(() => assertOperatorDocument(html("<main>" + body + "</main>" + script), expected));
  assert.doesNotThrow(() => assertOperatorDocument(html(body + script, robots + '<meta name="robots" content="noindex">'), expected));
  for (const markup of [
    html('<div nonce="' + nonce + '">' + body + '</div>'),
    html(body + '<!--' + script + '-->'),
    html(body + '<template>' + script + '</template>'),
    html(body + '<script type="application/json" nonce="' + nonce + '">{}</script>'),
    html(body + script + '<script src="/other.js"></script>'),
    html(body + script.replace(nonce, "wrong")),
    html("<script>" + body + "</script>" + script),
    html("<div hidden>" + body + "</div>" + script),
    html(body + script, '<meta name="robots" content="noindexfake">'),
    html(body + script, '<meta name="robots">'),
    html(body + script, '<!--' + robots + '-->'),
    html(body + script, robots + '<meta name="robots" content="index">'),
    html(body + script, '<meta name="robots" content="noindex,all">'),
    html(body + script, robots, 'lang="ar" dir="ltr"'),
  ]) assert.throws(() => assertOperatorDocument(markup, expected), undefined, markup);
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
  ]) assert.throws(() => assertOperatorDocument(html(body + inert), expected), /no executable SSR scripts/, inert);
  for (const active of [
    script, tag('type="module" nomodule src="/modern.js"'), tag('', 'start()'),
    tag('type="text/javascript" language="unknown"', 'start()'),
  ]) assert.doesNotThrow(() => assertOperatorDocument(html(body + active), expected), active);
});

test("operator SSR rejects React client fallback despite correct policy and body", () => {
  for (const markup of [
    '<!--$!--><template></template>' + body + '<!--/$-->' + script,
    body + script + '<script nonce="' + nonce + '">$RX("B:0")</script>',
  ]) assert.throws(() => assertOperatorDocument(html(markup), expected), /client rendering/);
});

test("404 recovery must be a real Arabic link to the public root", () => {
  const notFound = { ...expected, expectedStatus: 404 };
  const link = '<a href="/">العودة إلى لوحة المشغّل</a>';
  assert.doesNotThrow(() => assertOperatorDocument(html(body + link + script), notFound));
  for (const invalid of [
    '<a href="/private">العودة إلى لوحة المشغّل</a>',
    '<template>' + link + '</template>',
    '<!--' + link + '-->',
    '<div hidden>' + link + '</div>',
    '<dialog>' + link + '</dialog>',
    '<details><summary>Collapsed</summary>' + link + '</details>',
    '<object>' + link + '</object>',
  ]) assert.throws(() => assertOperatorDocument(html(body + invalid + script), notFound));
});
test("native invocation admits only isolated development and production inputs", (t) => {
  const app = mkdtempSync(join(tmpdir(), "operator-invocation-"));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  assert.throws(() => operatorInvocation(["--unknown"], app), /Use no arguments/);
  assert.throws(() => operatorInvocation(["--dev"], app), /frozen workspace dependencies/);

  const nextCli = join(app, "node_modules", "next", "dist", "bin", "next");
  mkdirSync(dirname(nextCli), { recursive: true });
  writeFileSync(nextCli, "");
  const development = operatorInvocation(["--dev"], app);
  assert.equal(development.app, app);
  assert.equal(development.nextCli, nextCli);
  assert.equal(development.mode, "dev");
  assert.equal(development.env.NODE_ENV, "development");
  assert.equal(development.development, true);

  assert.throws(() => operatorInvocation([], app), /production HTTP smoke/);
  mkdirSync(join(app, ".next"));
  writeFileSync(join(app, ".next", "BUILD_ID"), "fixture");
  const production = operatorInvocation([], app);
  assert.equal(production.mode, "start");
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

const healthyHostFixture = "require('node:http').createServer((req,res)=>res.end('healthy')).listen(Number(process.argv[1]),'127.0.0.1',()=>console.log('Ready in 1ms'))";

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

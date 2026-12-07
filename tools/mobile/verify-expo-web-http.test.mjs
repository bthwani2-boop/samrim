import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requestWebHttp } from "../dev/web-http.mjs";
import { assertAssetResponse, spaApplication, verifySpaExport, withLoopback } from "./verify-expo-web-http.mjs";
import { assertExpoSpaDocument, documentAssets } from "./expo-spa-document.mjs";

const page = { route: "merchant/", title: "بثواني — التاجر", body: "تسجيل الدخول أو الانضمام" };
const document = (body, title = page.title, attrs = 'lang="ar" dir="rtl"') =>
  '<html ' + attrs + '><head><title>' + title + '</title></head><body>' + body + '</body></html>';
const origin = "http://127.0.0.1:32123";
const script = "/_expo/static/js/web/index-abc.js";

test("Expo loopback returns the verified receipt only after actual server closure", { timeout: 5000 }, async () => {
  let server;
  let closed = false;
  const expected = { routes: 1, assets: 0 };
  const fixture = { client: "synthetic-export", middleware(request, response) {
    server = request.socket.server;
    server.once("close", () => { closed = true; });
    response.end("verified");
  }};
  const receipt = await withLoopback(fixture, async (address, client) => {
    assert.equal(client, "synthetic-export");
    const response = await fetch(address);
    assert.equal(await response.text(), "verified");
    assert.equal(closed, false);
    return expected;
  });
  assert.equal(closed, true);
  assert.equal(server.listening, false);
  assert.deepEqual(receipt, expected);
});

test("Expo loopback preserves verification failure and closes its actual listener", { timeout: 5000 }, async () => {
  let server;
  let closed = false;
  const failure = new Error("isolated verification rejected");
  const fixture = { client: "synthetic-export", middleware(request, response) {
    server = request.socket.server;
    server.once("close", () => { closed = true; });
    response.end("verified");
  }};
  await assert.rejects(() => withLoopback(fixture, async address => {
    assert.equal(await (await fetch(address)).text(), "verified");
    throw failure;
  }), error => error === failure);
  assert.equal(closed, true);
  assert.equal(server.listening, false);
});

test("Expo loopback rejects unexpected closure instead of certifying a receipt", { timeout: 5000 }, async () => {
  let server;
  const fixture = { client: "synthetic-export", middleware(request, response) {
    server = request.socket.server;
    response.end("verified");
  }};
  await assert.rejects(() => withLoopback(fixture, async address => {
    assert.equal(await (await fetch(address)).text(), "verified");
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    return { routes: 1, assets: 0 };
  }), /Server is not running/);
});

test("native SPA export serves only the empty public shell and exact assets; no application mutation routes", async t => {
  const base = mkdtempSync(join(tmpdir(), "bthwani-spa-export-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const index = '<!doctype html>' + document('<div id="root"></div><script src="' + script + '" defer></script>');
  const asset = join(base, ...script.slice(1).split("/"));
  mkdirSync(join(base, "_expo", "static", "js", "web"), { recursive: true });
  writeFileSync(join(base, "index.html"), index);
  writeFileSync(asset, "console.log('native export fixture');");
  assert.doesNotThrow(() => assertExpoSpaDocument(index, { name: "merchant", stage: "export" }));
  for (const bad of [
    index.replace('dir="rtl"', 'dir="ltr"'),
    index.replace('<div id="root"></div>', '<div id="root">private</div>'),
    index.replace('<div id="root"></div>', '<div id="root"></div><main>private</main>'),
    index.replace('<div id="root"></div>', '<div id="root"></div><div id="root"></div>'),
  ]) assert.throws(() => assertExpoSpaDocument(bad, { name: "merchant", stage: "export" }), /SPA/);
  await withLoopback(spaApplication(base, "merchant"), async address => {
    for (const route of ["/", "/orders", "/activate", "/retired"]) {
      const r = await requestWebHttp(address + route);
      assert.equal(r.status, 200);
      assert.equal(await r.text(), index);
    }
    const [entry] = documentAssets(index, address);
    await assertAssetResponse(await requestWebHttp(address + script), Buffer.from("console.log('native export fixture');"), entry);
    for (const route of ["/api/admission", "/api%2fadmission", "/_expo/server/render.js"]) {
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
        const r = await requestWebHttp(address + route, { method });
        assert.equal(r.status, 404);
        assert.equal(r.headers.get("location"), null);
      }
    }
    for (const route of ["/orders", "/activate"]) {
      const r = await requestWebHttp(address + route, { method: "POST" });
      assert.equal(r.status, 405);
      assert.equal(r.headers.get("allow"), "GET, HEAD");
    }
    assert.equal((await requestWebHttp(address + "/_expo/static/missing.js")).status, 404);
    // Exercise every prohibited ASCII code point on the real HTTP boundary.
    for (const code of [...Array.from({ length: 32 }, (_, index) => index), 0x7f, 0x5c]) {
      const encoded = "%" + code.toString(16).padStart(2, "0");
      assert.equal((await requestWebHttp(address + "/_expo/static/" + encoded + ".js")).status, 400, encoded);
    }
    for (const encoded of ["%20", "%21", "%7e", "%C3%A9"]) {
      assert.equal((await requestWebHttp(address + "/_expo/static/" + encoded + ".js")).status, 404, encoded);
    }
  });
  // Exercise the same complete host inventory and receipt logic as the CLI
  // for both operational surfaces, rather than a separate Captain harness.
  const merchant = await verifySpaExport("merchant", base);
  const captain = await verifySpaExport("captain", base);
  assert.deepEqual(merchant, { routes: 213, assets: 1 });
  assert.deepEqual(captain, { routes: 93, assets: 1 });
  await assert.rejects(() => verifySpaExport("customer", base), /pre-release indexing refusal/);
  const customerIndex = index.replace("</head>", '<meta name="robots" content="noindex, nofollow" /></head>');
  writeFileSync(join(base, "index.html"), customerIndex);
  const customer = await verifySpaExport("customer", base);
  assert.deepEqual(customer, { routes: 249, assets: 1 });
  for (const bad of [customerIndex.replace("noindex, nofollow", "index, follow"), customerIndex.replace("</head>", '<meta name="robots" content="index" /></head>')]) assert.throws(() => assertExpoSpaDocument(bad, { name: "customer", stage: "export" }), /pre-release indexing refusal/);
  writeFileSync(join(base, "index.html"), index);
  mkdirSync(join(base, "server"));
  assert.throws(() => spaApplication(base, "merchant"), /no server artifacts/);
  rmdirSync(join(base, "server"));
  writeFileSync(join(base, "private.html"), "not a single-page artifact");
  assert.throws(() => spaApplication(base, "merchant"), /exactly one HTML/);
});

test("real asset response requires HTTP success, correct MIME and exact exported bytes", async () => {
  const asset = documentAssets('<script src="' + script + '"></script>', origin)[0];
  const bytes = Buffer.from("console.log('compiled');");
  const response = (body, status = 200, mime = "application/javascript") =>
    new Response(body, { status, headers: { "content-type": mime } });
  await assert.doesNotReject(() => assertAssetResponse(response(bytes), bytes, asset));
  await assert.rejects(() => assertAssetResponse(response(bytes, 404), bytes, asset), /HTTP status/);
  await assert.rejects(() => assertAssetResponse(response(bytes, 200, "text/html"), bytes, asset), /MIME/);
  await assert.rejects(() => assertAssetResponse(response("changed"), bytes, asset), /differ/);
  await assert.rejects(() => assertAssetResponse(response(""), Buffer.alloc(0), asset), /empty/);
});

test("a response MIME prefix is not an executable MIME essence", async () => {
  const asset = { url: script, file: script.slice(1), type: "script" };
  const bytes = Buffer.from("console.log('compiled');");
  for (const mime of ["application/javascript+json", "text/javascript-extra", "text/html"]) {
    await assert.rejects(() => assertAssetResponse(new Response(bytes, { headers: { "content-type": mime } }), bytes, asset), /MIME/);
  }
  await assert.doesNotReject(() => assertAssetResponse(new Response(bytes, { headers: { "content-type": "text/javascript; charset=utf-8" } }), bytes, asset));
});

test("stylesheet responses require CSS MIME and absent MIME never passes", async () => {
  const css = "/_expo/static/css/web/app.css";
  const asset = { url: css, file: css.slice(1), type: "style" };
  const bytes = Buffer.from("body { display: block }");
  await assert.doesNotReject(() => assertAssetResponse(new Response(bytes, { headers: { "content-type": "text/css; charset=utf-8" } }), bytes, asset));
  for (const headers of [{}, { "content-type": "text/css-extra" }, { "content-type": "application/javascript" }]) {
    await assert.rejects(() => assertAssetResponse(new Response(bytes, { headers }), bytes, asset), /MIME/);
  }
});

test("Expo smoke CLI rejects unsupported surfaces and malformed dispatch before starting a host", () => {
  const script = fileURLToPath(new URL("./verify-expo-web-http.mjs", import.meta.url));
  for (const args of [["--app", "unknown"], ["--app"], ["--app", "merchant", "customer"], ["--host", "unknown"], ["--other", "customer"]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10000 });
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /Usage: verify-expo-web-http|Unknown isolated Expo host/);
    assert.doesNotMatch(result.stdout, /EXPO_WEB_SMOKE_PASS/);
  }
});

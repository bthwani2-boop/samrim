import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToPipeableStream } from "react-dom/server";
import { assertHtmlDocument, assertIsolatedSsrEnvironment, assertNoSsrEnvironmentFiles, elements, htmlElement, isExecutableScriptEntry, isolatedSsrEnvironment, javascriptMimes, mimeEssence, parseDocument, requestSsr } from "../dev/ssr-document.mjs";
import { assertAssetResponse, spaApplication, verifySpaExport, withLoopback } from "./verify-expo-web-http.mjs";
import { assertExpoSpaDocument, documentAssets, expoCliRequire } from "./expo-spa-document.mjs";

const page = { route: "merchant/", title: "بثواني — التاجر", body: "تسجيل الدخول أو الانضمام" };
const document = (body, title = page.title, attrs = 'lang="ar" dir="rtl"') =>
  '<html ' + attrs + '><head><title>' + title + '</title></head><body>' + body + '</body></html>';
const origin = "http://127.0.0.1:32123";
const script = "/_expo/static/js/web/index-abc.js";
const preload = ref => '<link rel="preload" href="' + ref + '" as="script"/>';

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

test("SSR requires actual product body independently of metadata", () => {
  assert.doesNotThrow(() => assertHtmlDocument(document("<main>" + page.body + "</main>"), page));
  for (const markup of [
    "<main></main>",
    "<script>" + page.body + "</script>",
    "<style>" + page.body + "</style>",
    "<template>" + page.body + "</template>",
    "<!--" + page.body + "-->",
  ]) assert.throws(() => assertHtmlDocument(document(markup), page), /required product body/);
  assert.throws(() => assertHtmlDocument(document(page.body, "wrong"), page), /wrong document title/);
  assert.throws(() => assertHtmlDocument(document(page.body, page.title, 'lang="ar" dir="ltr"'), page), /RTL/);
  assert.throws(() => assertHtmlDocument(document(page.body + " Requiring unknown module"), page), /Metro module error/);
});

test("SSR document direction and language belong to the Arabic root, not the body", () => {
  for (const attributes of ['dir="ltr"', 'dir="auto"', 'dir="rtl"', 'lang="en"', 'lang=""', 'lang="ar"']) {
    const html = document(page.body).replace("<body>", "<body " + attributes + ">");
    assert.throws(() => assertHtmlDocument(html, page), /body.*direction or language/i, attributes);
  }
  const mixed = document('<main>' + page.body + '<span dir="ltr" lang="en">+967</span><bdi>ABC</bdi></main>')
    .replace("<body>", '<body style="margin:0">');
  assert.doesNotThrow(() => assertHtmlDocument(mixed, page));
});

test("SSR product text must belong to the active document rather than nonrendered markup", () => {
  const text = page.body;
  const excluded = [
    "<title>" + text + "</title>",
    "<iframe>" + text + "</iframe>",
    "<noembed>" + text + "</noembed>",
    "<noframes>" + text + "</noframes>",
    "<datalist><option>" + text + "</option></datalist>",
    "<select><option selected>Other</option><option>" + text + "</option></select>",
    "<select><optgroup label=\"Group\"><option>" + text + "</option></optgroup></select>",
    "<canvas>" + text + "</canvas>",
    "<audio>" + text + "</audio>",
    "<video>" + text + "</video>",
    "<object>" + text + "</object>",
    "<dialog>" + text + "</dialog>",
    "<details><summary>Summary</summary><p>" + text + "</p></details>",
    "<ruby>word<rp>" + text + "</rp></ruby>",
    "<div hidden><main>" + text + "</main></div>",
  ];
  for (const markup of excluded) {
    assert.throws(() => assertHtmlDocument(document(markup), page), /required product body/, markup);
  }
  assert.throws(() => assertHtmlDocument(document(text, page.title, 'lang="ar" dir="rtl" hidden'), page), /required product body/);
  for (const markup of [
    "<main>" + text + "</main>",
    "<dialog open>" + text + "</dialog>",
    "<details><summary>" + text + "</summary><p>Collapsed</p></details>",
    "<details open><summary>Summary</summary><p>" + text + "</p></details>",
  ]) assert.doesNotThrow(() => assertHtmlDocument(document(markup), page), markup);
});

test("actual pinned React streaming errors never establish SSR proof", { timeout: 5000 }, async () => {
  const h = React.createElement;
  for (const scenario of ["complete", "early-error", "late-error", "late-success"]) {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    let ready = false;
    const Component = () => {
      if (scenario === "early-error") throw Error("isolated render failure");
      if (scenario.startsWith("late-")) {
        if (!ready) throw pending;
        if (scenario === "late-error") throw Error("isolated render failure");
      }
      return h("main", null, page.body);
    };
    const tree = h("html", { lang: "ar", dir: "rtl" },
      h("head", null, h("title", null, page.title)),
      h("body", null, h(React.Suspense, { fallback: h("main", null, page.body) }, h(Component))));
    const output = new PassThrough();
    let markup = "";
    let errors = 0;
    output.on("data", chunk => { markup += chunk; });
    const complete = new Promise((resolve, reject) => {
      output.once("end", resolve);
      output.once("error", reject);
    });
    const stream = renderToPipeableStream(tree, {
      onError() { errors++; },
      onShellError(error) { output.destroy(error); },
      onShellReady() {
        stream.pipe(output);
        if (scenario.startsWith("late-")) setImmediate(() => { ready = true; release(); });
      },
    });
    await complete;
    if (scenario.endsWith("-error")) {
      assert.equal(errors, 1, scenario);
      assert.ok(markup.includes(scenario === "early-error" ? "<!--$!-->" : '$RX("B:'), scenario);
      assert.throws(() => assertHtmlDocument(markup, page), /client rendering/, scenario);
    } else {
      assert.equal(errors, 0, scenario);
      assert.doesNotThrow(() => assertHtmlDocument(markup, page), scenario);
    }
  }
});

test("SSR rejects active React client-render instructions, not inert lookalikes", () => {
  for (const markup of [
    '<!--$!--><template></template>' + page.body + '<!--/$-->',
    page.body + '<template data-rxi="" data-bid="B:0"></template>',
    page.body + '<script>$RX("B:0")</script>',
  ]) assert.throws(() => assertHtmlDocument(document(markup), page), /client rendering/);
  for (const markup of [
    '<!--$-->' + page.body + '<!--/$-->',
    page.body + '<script>const sample = \'$RX("B:0")\';</script>',
    page.body + '<script type="application/json">"$RX(B:0)"</script>',
    page.body + '<template><!--$!--><template data-rxi="" data-bid="B:0"></template></template>',
    page.body + '<textarea><!--$!--></textarea>',
    page.body + '<script>$RX=function(){};</script>',
  ]) assert.doesNotThrow(() => assertHtmlDocument(document(markup), page));
});

test("SPA shell admits only the native empty mount, static fallback and external entry scripts", () => {
  const root = '<div id="root"></div>';
  const entry = '<script src="' + script + '" defer></script>';
  const fallback = '<noscript> يجب تفعيل JavaScript لتشغيل التطبيق. </noscript>';
  const shell = content => "<!doctype html>" + document(content + entry);
  assert.doesNotThrow(() => assertExpoSpaDocument(shell(root), { name: "merchant", stage: "export" }));
  assert.doesNotThrow(() => assertExpoSpaDocument(shell(fallback + root), { name: "merchant", stage: "export" }));
  for (const markup of [
    root + '<input type="hidden" value="synthetic-private">',
    root + '<div hidden>synthetic-private</div>',
    root + '<img src="/synthetic-private.png">',
    root + '<template><div id="root">synthetic-private</div></template>',
    root + '<noscript>synthetic-private</noscript>',
    root + fallback + fallback,
    '<div id="root" hidden></div>',
    '<div id="root" data-private="synthetic-private"></div>',
    root + '<script>globalThis.syntheticPrivate = "fixture"</script>',
    root + '<script type="application/json">{"syntheticPrivate":true}</script>',
  ]) assert.throws(() => assertExpoSpaDocument(shell(markup), { name: "merchant", stage: "export" }), /SPA/, markup);
});

test("the same Expo document owner admits native generated output and rejects competing shell authority in both stages", () => {
  for (const name of ["customer", "merchant", "captain"]) {
    const app = fileURLToPath(new URL("../../apps/" + name + "/", import.meta.url));
    const source = readFileSync(join(app, "public", "index.html"), "utf8");
    const cli = expoCliRequire(app);
    const { injectAssetsIntoHtml } = cli("@expo/router-server/build/utils/html");
    const css = "/_expo/static/css/web/fixture.css";
    const emit = template => injectAssetsIntoHtml(template, {
      assets: { js: [script], css: [{ type: "css", href: css }], favicon: "/favicon.ico" },
      hydrate: false,
    });
    assert.doesNotThrow(() => assertExpoSpaDocument(source, { name, stage: "source" }));
    const output = emit(source);
    assert.doesNotThrow(() => assertExpoSpaDocument(output, { name, stage: "export" }));
    assert.deepEqual(documentAssets(output, origin).map(asset => asset.url).sort(), [css, script].sort());
    assert.throws(() => assertExpoSpaDocument(output, { name, stage: "source" }), /SPA/);
    assert.throws(() => assertExpoSpaDocument(source, { name, stage: "export" }), /SPA/);
    const corrupt = [
      source.replace('dir="rtl"', 'dir="rtl" style="direction:ltr"'),
      source.replace('dir="rtl"', 'dir="rtl" dir="ltr"'),
      source.replace('id="root"', 'id="root" dir="ltr"'),
      source.replace('id="root"', 'id="root" lang="en"'),
      source.replace('id="root"', 'id="root" style="direction:ltr"'),
      source.replace('<body>', '<body onload="document.dir=\'ltr\'">'),
      source.replace('</head>', '<script>document.dir="ltr"</script></head>'),
      source.replace('</head>', '<script type="application/json">{"synthetic":"fixture"}</script></head>'),
      source.replace('</head>', '<style>html{direction:ltr}</style></head>'),
      source.replace('</style>', '#root{direction:ltr}</style>'),
      source.replace('</head>', '<link rel="stylesheet" href="/unowned.css"></head>'),
      source.replace('</head>', '<meta http-equiv="refresh" content="0;url=/other"></head>'),
      source.replace('<div id="root"></div>', '<div id="root"></div><div id="root"></div>'),
      source.replace('يجب تفعيل JavaScript لتشغيل التطبيق.', 'synthetic-private'),
      source.replace('<noscript>', '<noscript><div id="root"></div>'),
      source.replace('<!doctype html>', ''),
    ];
    for (const bad of corrupt) {
      assert.notEqual(bad, source);
      assert.throws(() => assertExpoSpaDocument(bad, { name, stage: "source" }), /SPA/, name);
      assert.throws(() => assertExpoSpaDocument(emit(bad), { name, stage: "export" }), /SPA/, name);
    }
  }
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
      const r = await requestSsr(address + route);
      assert.equal(r.status, 200);
      assert.equal(await r.text(), index);
    }
    const [entry] = documentAssets(index, address);
    await assertAssetResponse(await requestSsr(address + script), Buffer.from("console.log('native export fixture');"), entry);
    for (const route of ["/api/admission", "/api%2fadmission", "/_expo/server/render.js"]) {
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
        const r = await requestSsr(address + route, { method });
        assert.equal(r.status, 404);
        assert.equal(r.headers.get("location"), null);
      }
    }
    for (const route of ["/orders", "/activate"]) {
      const r = await requestSsr(address + route, { method: "POST" });
      assert.equal(r.status, 405);
      assert.equal(r.headers.get("allow"), "GET, HEAD");
    }
    assert.equal((await requestSsr(address + "/_expo/static/missing.js")).status, 404);
    // Exercise every prohibited ASCII code point on the real HTTP boundary.
    for (const code of [...Array.from({ length: 32 }, (_, index) => index), 0x7f, 0x5c]) {
      const encoded = "%" + code.toString(16).padStart(2, "0");
      assert.equal((await requestSsr(address + "/_expo/static/" + encoded + ".js")).status, 400, encoded);
    }
    for (const encoded of ["%20", "%21", "%7e", "%C3%A9"]) {
      assert.equal((await requestSsr(address + "/_expo/static/" + encoded + ".js")).status, 404, encoded);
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

test("SSR assets include actual Expo JS preloads and styles, deduplicated", () => {
  const style = "/_expo/static/css/web/app.css";
  const html = preload(script) + '<script src="' + script + '"></script>' +
    '<link rel="stylesheet" href="' + style + '"/>';
  assert.deepEqual(documentAssets(html, origin), [
    { url: script, file: script.slice(1), type: "script" },
    { url: style, file: style.slice(1), type: "style" },
  ]);
});

test("missing or non-client executable references fail closed", () => {
  assert.throws(() => documentAssets("<html><script>inline()</script></html>", origin), /No executable/);
  for (const ref of [
    "https://example.invalid/a.js", "//example.invalid/a.js", "/_expo/server/render.js",
    "/_expo/static/js/web/index.js?next=1", "/_expo/static/js/web/index.js#fragment",
    "/_expo/static/js/web/index.css", "/_expo/static/js/web/%5cindex.js",
  ]) assert.throws(() => documentAssets(preload(ref), origin));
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

test("HTML tree, not tag-like text, establishes document and body evidence", () => {
  const invalid = [
    document('<div hidden>' + page.body + '</div>'),
    document('<textarea>' + page.body + '</textarea>'),
    document('<svg><title>' + page.body + '</title></svg>'),
    document('<script>const x = "<body>' + page.body + '</body>";</script>'),
    '<!-- <html lang="ar" dir="rtl"> --><head><title>' + page.title + '</title></head><body>' + page.body + '</body>',
  ];
  for (const html of invalid) assert.throws(() => assertHtmlDocument(html, page));
  assert.doesNotThrow(() => assertHtmlDocument(document('<main data-note="a>b">' + page.body + '</main>'), page));
});
test("asset inventory follows parsed HTML and ignores inert markup", () => {
  const fake = "/_expo/static/js/web/fake.js";
  const html = document('<template><script src="' + fake + '"></script></template>' +
    '<textarea><script src="' + fake + '"></script></textarea>' +
    '<script>const x = "<script src=\'' + fake + '\'>";</script>' +
    '<!-- <script src="' + fake + '"></script> -->' +
    '<script data-note="a>b" src="' + script + '"></script>');
  assert.deepEqual(documentAssets(html, origin), [{ url: script, file: script.slice(1), type: "script" }]);
  assert.throws(() => documentAssets('<template>' + preload(script) + '</template>', origin), /No executable/);
});
test("a fetched hint or inert data block never establishes an executable entry", () => {
  for (const html of [
    preload(script),
    '<link rel="modulepreload" href="' + script + '">',
    '<script type="application/json" src="' + script + '"></script>',
    '<script type="importmap" src="' + script + '"></script>',
    '<script nomodule src="' + script + '"></script>',
    '<script type="text/javascript; charset=utf-8" src="' + script + '"></script>',
    '<script type=" module " src="' + script + '"></script>',
    '<script language="vbscript" src="' + script + '"></script>',
    '<script for="other" event="onload" src="' + script + '"></script>',
  ]) assert.throws(() => documentAssets(html, origin), undefined, html);
  for (const attrs of ["", 'type="module"', 'type="text/javascript"', 'type=" APPLICATION/JAVASCRIPT "']) {
    const html = '<script ' + attrs + ' src="' + script + '"></script>';
    assert.deepEqual(documentAssets(html, origin), [{ url: script, file: script.slice(1), type: "script" }]);
  }
  assert.deepEqual(documentAssets('<script type="application/json">{}</script><script src="' + script + '"></script>', origin),
    [{ url: script, file: script.slice(1), type: "script" }]);
});

test("shared modern script entry admission distinguishes type, source and legacy attributes", () => {
  const cases = [
    ['type="application/json"', '{}', false],
    ['type="importmap"', '{}', false],
    ['type=" module "', 'start()', false],
    ['language="vbscript"', 'start()', false],
    ['nomodule src="/legacy.js"', '', false],
    ['type="module" nomodule src="/modern.js"', '', true],
    ['for="window"', 'start()', false],
    ['event="onload"', 'start()', false],
    ['src=""', 'start()', false],
    ['', '', false],
    ['', ' \t\n', false],
    ['', 'start()', true],
    ['type=" APPLICATION/JAVASCRIPT " src="/modern.js"', '', true],
  ];
  for (const [attributes, source, expected] of cases) {
    const markup = '<script ' + attributes + '>' + source + '</script>';
    const element = [...elements(parseDocument(markup))].find(node => htmlElement(node, "script"));
    assert.equal(isExecutableScriptEntry(element), expected, markup);
  }
  assert.deepEqual(documentAssets('<script type="module" nomodule src="' + script + '"></script>', origin),
    [{ url: script, file: script.slice(1), type: "script" }]);
});

test("asset admission resolves the actual document URL, not an unrelated root", () => {
  const entry = '<script src="' + script + '"></script>';
  for (const html of [
    '<base href="https://example.invalid/">' + entry,
    '<script src="http://user@127.0.0.1:32123' + script + '"></script>',
    '<script src="' + script + '?"></script>',
    '<script src="' + script + '#"></script>',
    '<script src="_expo/static/js/web/index-abc.js"></script>',
  ]) assert.throws(() => documentAssets(html, origin, "/nested/route"), undefined, html);
  assert.deepEqual(documentAssets(entry, origin, "/nested/route"),
    [{ url: script, file: script.slice(1), type: "script" }]);
});

test("a response MIME prefix is not an executable MIME essence", async () => {
  const asset = { url: script, file: script.slice(1), type: "script" };
  const bytes = Buffer.from("console.log('compiled');");
  for (const mime of ["application/javascript+json", "text/javascript-extra", "text/html"]) {
    await assert.rejects(() => assertAssetResponse(new Response(bytes, { headers: { "content-type": mime } }), bytes, asset), /MIME/);
  }
  await assert.doesNotReject(() => assertAssetResponse(new Response(bytes, { headers: { "content-type": "text/javascript; charset=utf-8" } }), bytes, asset));
});

test("non-executable links do not create assets and CSS preloads are checked", () => {
  const css = "/_expo/static/css/web/app.css";
  const html = '<link href="/favicon.ico"><link rel="icon" href="/favicon.ico">' +
    '<link rel="preload" as="font" href="/assets/example.woff2">' +
    '<link rel="preload" as="style" href="' + css + '">' +
    '<script type="" src="' + script + '"></script>';
  assert.deepEqual(documentAssets(html, origin), [
    { url: css, file: css.slice(1), type: "style" },
    { url: script, file: script.slice(1), type: "script" },
  ]);
  for (const markup of ['<link rel="stylesheet">', '<script src=""></script>', '<link rel="stylesheet" href="' + script + '">']) {
    assert.throws(() => documentAssets(html + markup, origin));
  }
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

test("a rendered document always requires one nonempty title even without an exact expected value", () => {
  const expected = { route: page.route, body: page.body };
  assert.doesNotThrow(() => assertHtmlDocument(document(page.body), expected));
  for (const head of ["", "<title></title>", "<title>  </title>", "<title>one</title><title>two</title>"]) {
    assert.throws(() => assertHtmlDocument('<html lang="ar" dir="rtl"><head>' + head + '</head><body>' + page.body + '</body></html>', expected), /document title/);
  }
});
test("document admission rejects missing metadata and explicit rendered body", () => {
  assert.throws(() => assertHtmlDocument('<html lang="ar" dir="rtl"><head></head><body>' + page.body + '</body></html>', page), /wrong document title/);
  assert.throws(() => assertHtmlDocument('<html lang="ar" dir="rtl"><head><title>' + page.title + '</title></head>' + page.body + '</html>', page), /missing rendered body/);
  assert.throws(() => assertHtmlDocument(document(page.body, page.title, 'dir="rtl"'), page), /Arabic document/);
});


test("shared SSR media admission rejects malformed or combined Content-Type fields", () => {
  for (const [header, essence] of [
    ["text/html", "text/html"],
    ["Text/HTML;Charset=\"utf-8\"", "text/html"],
    ["application/javascript; charset=utf-8", "application/javascript"],
    ["text/css; extension=\"a,b; c\"", "text/css"],
    ["text/html; extension=\"a\\\"b\"", "text/html"],
    ["text/html; ; charset=utf-8", "text/html"],
    ["text/html; extension=\" \\t!#[\\u0080\"", "text/html"],
    ["text/html; extension=\"a\\\\\\tb\"", "text/html"],
    ["text/html; extension=\"a\\\\\\u0080b\"", "text/html"],
  ]) assert.equal(mimeEssence(new Response(null, { headers: { "content-type": header } })), essence);
  assert.equal(mimeEssence(new Response(null)), "");
  assert.equal(mimeEssence({ headers: { get: () => "text/html " } }), "text/html");
  assert.equal(mimeEssence(new Response(null, { headers: { "content-type": "text/html;" } })), "text/html");
  assert.equal(mimeEssence(new Response(null, { headers: { "content-type": `text/html${";".repeat(4096)}` } })), "text/html");
  for (const header of [
    "text/html; charset=utf-8, application/json",
    "text/",
    "text/html; charset=\"utf-8\", text/plain",
    "text/html; charset=utf-8, text/html; charset=utf-8",
    "text/html, text/html",
    "text/html; charset",
    "text/html; charset=",
    "text/html; charset=\"utf-8",
    "text/html; charset=\"utf-8\" trailing",
    "text/html; charset =utf-8",
    "text /html",
  ]) assert.throws(() => mimeEssence(new Response(null, { headers: { "content-type": header } })), undefined, header);
});

test("SSR admits only unambiguous UTF-8 text on the actual HTTP boundary", async () => {
  const arabic = "بثواني";
  const document = '<html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>بثواني</title></head><body>' + arabic + '</body></html>';
  const server = createServer((request, response) => {
    const cases = {
      "/valid": ["text/html; Charset=\"UTF-8\"", Buffer.from(document)],
      "/legacy": ["text/html; charset=windows-1252", Buffer.from(document)],
      "/duplicate": ["text/html; charset=utf-8; CHARSET=windows-1252", Buffer.from(document)],
      "/same": ["text/html; charset=utf-8; CHARSET=utf-8", Buffer.from(document)],
      "/bad-utf8": ["text/html; charset=utf-8", Buffer.concat([Buffer.from(document), Buffer.from([0xc0, 0xaf])])],
      "/bad-json": ["application/json", Buffer.from([0x22, 0xff, 0x22])],
      "/meta": ["text/html", Buffer.from(document)],
      "/bom": ["text/html", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(document.replace('<meta charset="utf-8">', ''))])],
      "/missing-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', ''))],
      "/wrong-meta": ["text/html", Buffer.from(document.replace('charset="utf-8"', 'charset="windows-1252"'))],
      "/late-meta": ["text/html", Buffer.from(document.replace("<head>", "<head>" + " ".repeat(1024)))],
      "/comment-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', '<!--<meta charset="utf-8">-->'))],
      "/conflicting-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', '<meta charset="windows-1252"><meta charset="utf-8">'))],
      "/legacy-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><meta charset="utf-8">'))],
    };
    const [media, bytes] = cases[request.url];
    response.setHeader("Content-Type", media);
    response.end(bytes);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    for (const route of ["/valid", "/meta", "/bom"]) {
      const good = await requestSsr(base + route);
      assertHtmlDocument(await good.text(), { body: arabic, route });
    }
    for (const route of ["/legacy", "/duplicate", "/same", "/bad-utf8", "/bad-json", "/missing-meta", "/wrong-meta", "/late-meta", "/comment-meta", "/conflicting-meta", "/legacy-meta"]) {
      await assert.rejects(() => requestSsr(base + route), /Content-Type|UTF-8/, route);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
test("shared SSR MIME admission rejects adversarial empty parameters within a bounded time", () => {
  const moduleUrl = new URL("../dev/ssr-document.mjs", import.meta.url).href;
  const source = [
    'import assert from "node:assert/strict";',
    'import { performance } from "node:perf_hooks";',
    `import { mimeEssence } from ${JSON.stringify(moduleUrl)};`,
    'const header = "!/!;" + "\\t;".repeat(24) + "!";',
    'const response = new Response(null, { headers: { "content-type": header } });',
    'assert.equal(response.headers.get("content-type"), header);',
    'assert.throws(() => mimeEssence(response), /Invalid or combined Content-Type/);',
    'const timings = [];',
    'for (const size of [1000, 4000, 12000]) {',
    '  const value = "text/html;" + " ".repeat(size) + ",";',
    '  const response = new Response(null, { headers: { "content-type": value } });',
    '  assert.equal(response.headers.get("content-type"), value);',
    '  const started = performance.now();',
    '  assert.throws(() => mimeEssence(response), /Invalid or combined Content-Type/);',
    '  timings.push(performance.now() - started);',
    '}',
    'assert.ok(timings[2] <= timings[0] * 24 + 5, JSON.stringify(timings));',
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: process.cwd(), encoding: "utf8", timeout: 2000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
});

test("native SSR transport rejects singleton duplicates before field normalization", async () => {
  const asset = { url: script, file: script.slice(1), type: "script" };
  const bytes = Buffer.from("console.log('compiled');");
  const server = createServer((request, response) => {
    switch (request.url) {
      case "/valid":
        response.setHeader("Content-Type", "application/javascript; charset=utf-8");
        break;
      case "/quoted":
        response.setHeader("Content-Type", 'application/javascript; extension="a, b"');
        break;
      case "/split":
        response.setHeader("Content-Type", ['application/javascript; extension="a', 'b"']);
        break;
      case "/identical":
        response.setHeader("Content-Type", ["application/javascript", "application/javascript"]);
        break;
      case "/combined":
        response.setHeader("Content-Type", "application/javascript; charset=utf-8, text/html");
        break;
      case "/redirect":
        response.writeHead(302, { Location: "/" });
        response.end();
        return;
      case "/duplicate-location":
        response.writeHead(302, { Location: ["/", "/"] });
        response.end();
        return;
      case "/empty":
        response.writeHead(204);
        response.end();
        return;
      case "/interrupted":
        response.writeHead(200, { "Content-Type": "application/javascript", "Content-Length": bytes.length + 100 });
        response.write(bytes);
        response.destroy();
        return;
      case "/hang":
        return;
      default:
        response.setHeader("Content-Type", ["application/javascript; charset=utf-8", "text/html"]);
    }
    response.end(bytes);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    for (const route of ["/valid", "/quoted"]) {
      await assertAssetResponse(await requestSsr(base + route), bytes, asset);
    }
    for (const route of ["/invalid", "/split", "/identical", "/duplicate-location"]) {
      await assert.rejects(() => requestSsr(base + route), /singleton field/);
    }
    await assert.rejects(() => requestSsr(base + "/combined"), /Content-Type/);
    const redirect = await requestSsr(base + "/redirect");
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/");
    const empty = await requestSsr(base + "/empty");
    assert.equal(empty.status, 204);
    assert.equal((await empty.arrayBuffer()).byteLength, 0);
    const head = await requestSsr(base + "/valid", { method: "HEAD" });
    assert.equal(mimeEssence(head), "application/javascript");
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    await assert.rejects(() => requestSsr(base + "/interrupted"));
    await assert.rejects(() => requestSsr(base + "/hang", { signal: AbortSignal.timeout(50) }));
    for (const invalid of [
      "https://127.0.0.1:32123/",
      "http://example.invalid:32123/",
      "http://127.0.0.1/",
      "http://user@127.0.0.1:32123/",
      "http://127.0.0.1:32123/#fragment",
    ]) await assert.rejects(() => requestSsr(invalid), /loopback HTTP endpoint/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("isolated host environment admits system essentials, never owner activation or Node injection", () => {
  const input = { PATH: "synthetic-path", SystemRoot: "synthetic-root", BTHWANI_ISOLATED_TEST_MODE: "true",
    OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true", EXPO_PUBLIC_DSH_API_URL: "https://example.invalid",
    NODE_OPTIONS: "--require synthetic-preload", HTTPS_PROXY: "https://example.invalid", NODE_V8_COVERAGE: "synthetic-coverage", NODE_ENV: "test" };
  const admitted = isolatedSsrEnvironment(input);
  assert.equal(admitted.PATH, "synthetic-path");
  assert.equal(admitted.SystemRoot, "synthetic-root");
  assert.equal(admitted.NODE_ENV, "production");
  assert.equal(admitted.NODE_V8_COVERAGE, "");
  assert.throws(() => assertIsolatedSsrEnvironment({ ...admitted, NODE_V8_COVERAGE: "synthetic-coverage" }));
  assert.doesNotThrow(() => assertIsolatedSsrEnvironment(admitted));
  for (const name of ["BTHWANI_ISOLATED_TEST_MODE", "OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF",
    "EXPO_PUBLIC_DSH_API_URL", "NODE_OPTIONS", "HTTPS_PROXY"]) {
    assert.equal(Object.hasOwn(admitted, name), false);
    assert.throws(() => assertIsolatedSsrEnvironment({ ...admitted, [name]: input[name] }), /not isolated/);
  }
  assert.throws(() => assertIsolatedSsrEnvironment({ ...admitted, NODE_ENV: "test" }), /Invalid isolated/);
  assert.throws(() => isolatedSsrEnvironment(input, "test"), /Unknown SSR mode/);
});

test("real loopback rejects oversized bodies, duplicate security fields and late metadata", async t => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/duplicate") res.setHeader("X-Frame-Options", ["DENY", "DENY"]);
    if (req.url === "/trailer") {
      res.setHeader("Trailer", "Content-Security-Policy");
      res.write("html");
      res.addTrailers({ "Content-Security-Policy": "script-src *" });
    }
    if (req.url === "/encoding") res.setHeader("Content-Encoding", "gzip");
    res.end("123456789");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  assert.equal(await (await requestSsr(base, { maxBytes: 9 })).text(), "123456789");
  await assert.rejects(requestSsr(base, { maxBytes: 8 }), /exceeds admitted size/);
  await assert.rejects(requestSsr(base + "/duplicate"), /Multiple occurrences/);
  await assert.rejects(requestSsr(base + "/trailer"), /Critical SSR response field/);
  await assert.rejects(requestSsr(base + "/encoding"), /Unsupported SSR content coding/);
  await assert.rejects(requestSsr(base, { maxBytes: -1 }), /Invalid SSR response limit/);
});

test("actual spawned SSR worker cannot inherit Windows account metadata or owner settings", () => {
  const shared = new URL("../dev/ssr-document.mjs", import.meta.url).href;
  const names = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "USERDOMAIN", "USERNAME"];
  const blocked = ["BTHWANI_SYNTHETIC_SECRET", "EXPO_PUBLIC_DSH_API_URL", "NODE_OPTIONS", "HTTPS_PROXY"];
  const probe = [
    'import assert from "node:assert/strict";',
    `import { assertIsolatedSsrEnvironment } from ${JSON.stringify(shared)};`,
    `const names = ${JSON.stringify(names)};`,
    `const blocked = ${JSON.stringify(blocked)};`,
    "assertIsolatedSsrEnvironment(process.env);",
    'assert.equal(process.env.NODE_V8_COVERAGE, "");',
    'for (const name of blocked) assert.equal(process.env[name], undefined, name);',
    'for (const name of names) {',
    '  assert.equal(process.env[name], process.platform === "win32" ? "" : undefined, name);',
    '  assert.throws(() => assertIsolatedSsrEnvironment({ ...process.env, [name]: "SYNTHETIC" }));',
    '}',
  ].join("\n");
  const parent = [
    'import assert from "node:assert/strict";',
    'import { spawnSync } from "node:child_process";',
    `import { isolatedSsrEnvironment } from ${JSON.stringify(shared)};`,
    `for (const name of ${JSON.stringify([...names, ...blocked])}) process.env[name] = "SYNTHETIC";`,
    `const result = spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(probe)}], {`,
    '  env: isolatedSsrEnvironment(), encoding: "utf8", timeout: 10000, windowsHide: true,',
    '});',
    "assert.equal(result.error, undefined, result.error?.message);",
    "assert.equal(result.status, 0, result.stderr);",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", parent], {
    env: isolatedSsrEnvironment(), encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
});

test("isolated SSR admits only an inspectable directory with no environment entries", t => {
  const root = mkdtempSync(join(tmpdir(), "bthwani-ssr-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, "app");
  assert.throws(() => assertNoSsrEnvironmentFiles(app));
  mkdirSync(app);
  writeFileSync(join(app, ".env.example"), "FIXTURE_ONLY=1");
  assert.doesNotThrow(() => assertNoSsrEnvironmentFiles(app));
  assert.throws(() => assertNoSsrEnvironmentFiles(join(app, ".env.example")));
  for (const name of [".env", ".env.local", ".env.production", ".env.production.local",
    ".env.development", ".env.development.local", ".env.test", ".env.test.local"]) {
    const file = join(app, name);
    writeFileSync(file, "FIXTURE_ONLY=1");
    assert.throws(() => assertNoSsrEnvironmentFiles(app), /environment file is not admitted/);
    rmSync(file);
  }
  const directory = join(app, ".env.local");
  mkdirSync(directory);
  assert.throws(() => assertNoSsrEnvironmentFiles(app), /environment file is not admitted/);
  rmSync(directory, { recursive: true });
  // A dangling directory link is still a forbidden entry, not evidence of absence.
  symlinkSync(join(root, "missing-target"), directory, "junction");
  assert.throws(() => assertNoSsrEnvironmentFiles(app), /environment file is not admitted/);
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


test("shared SSR transport admits only consistent HTTP response framing", async t => {
  const server = createServer((req, res) => {
    switch (req.url) {
      case "/no-content": res.writeHead(204); res.end(); break;
      case "/no-content-length": res.writeHead(204, { "Content-Length": "0" }); res.end(); break;
      case "/no-content-transfer": res.writeHead(204, { "Transfer-Encoding": "chunked" }); res.end(); break;
      case "/reset": res.writeHead(205, { "Content-Length": "0" }); res.end(); break;
      case "/reset-chunked": res.writeHead(205, { "Transfer-Encoding": "chunked" }); res.end(); break;
      case "/reset-content": res.writeHead(205, { "Content-Length": "4" }); res.end("body"); break;
      case "/reset-content-chunked": res.writeHead(205, { "Transfer-Encoding": "chunked" }); res.end("body"); break;
      case "/not-modified": res.writeHead(304, { "Content-Length": "4" }); res.end(); break;
      case "/unsupported-transfer": res.writeHead(200, { "Transfer-Encoding": "gzip, chunked" }); res.end("body"); break;
      default: res.writeHead(200, { "Content-Length": "4" }); res.end("body");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  const base = "http://127.0.0.1:" + server.address().port;
  for (const [route, status] of [["/no-content", 204], ["/reset", 205], ["/reset-chunked", 205], ["/not-modified", 304]]) {
    const response = await requestSsr(base + route, { maxBytes: 0 });
    assert.equal(response.status, status);
    assert.equal((await response.arrayBuffer()).byteLength, 0);
  }
  const head = await requestSsr(base + "/", { method: "HEAD", maxBytes: 0 });
  assert.equal(head.headers.get("content-length"), "4");
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(await (await requestSsr(base + "/")).text(), "body");
  assert.equal(await (await requestSsr(base + "/", { method: "POST" })).text(), "body");
  for (const [route, expected] of [
    ["/no-content-length", /Invalid SSR 204 response framing/],
    ["/no-content-transfer", /Invalid SSR 204 response framing/],
    ["/reset-content", /Invalid SSR 205 content length/],
    ["/reset-content-chunked", /Unexpected content in bodyless SSR response/],
    ["/unsupported-transfer", /Unsupported SSR transfer coding/],
  ]) {
    await t.test(route, async () => {
      await assert.rejects(() => requestSsr(base + route), expected);
    });
  }
});

test("shared SSR transport settles every response transition and closes rejected sockets", { timeout: 10000 }, async t => {
  const sockets = new Set();
  const requests = [];
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let received = "";
    socket.on("data", chunk => {
      received += chunk.toString("ascii");
      if (!received.includes("\r\n\r\n")) return;
      socket.removeAllListeners("data");
      const [method, route] = received.split(" ");
      requests.push([method, route]);
      const ok = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
      const upgrade = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
      switch (route) {
        case "/upgrade": socket.write(upgrade + "not HTTP"); break;
        case "/upgrade-close": socket.end(upgrade); break;
        case "/interim": socket.end("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\n\r\n" + ok); break;
        case "/interim-close": socket.end("HTTP/1.1 103 Early Hints\r\n\r\n"); break;
        case "/silent": break;
        case "/partial": socket.write("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nx"); break;
        case "/close": socket.destroy(); break;
        default: socket.end(ok);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  const base = "http://127.0.0.1:" + server.address().port;
  async function bounded(operation) {
    let timer;
    try {
      return await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("fixture deadline exceeded: SSR request did not settle")), 1500);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }
  for (const route of ["/upgrade", "/upgrade-close"]) {
    await assert.rejects(() => bounded(requestSsr(base + route, { signal: AbortSignal.timeout(250) })),
      /SSR protocol upgrade is not admitted/, route);
  }
  for (const route of ["/interim-close", "/close", "/silent", "/partial"]) {
    await assert.rejects(() => bounded(requestSsr(base + route, { signal: AbortSignal.timeout(250) })),
      error => !error.message.includes("fixture deadline exceeded"), route);
  }
  const count = requests.length;
  await assert.rejects(() => bounded(requestSsr(base, { method: "connect", signal: AbortSignal.timeout(250) })),
    /SSR CONNECT is not admitted/);
  assert.equal(requests.length, count, "CONNECT must not reach the server");
  assert.equal(await (await bounded(requestSsr(base + "/interim"))).text(), "ok");
  assert.equal(await (await bounded(requestSsr(base + "/"))).text(), "ok");
  const deadline = Date.now() + 1000;
  while (sockets.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sockets.size, 0, "all response and rejected transport sockets must close");
});

test("the shared JavaScript MIME vocabulary cannot be extended or weakened by a consumer", async () => {
  const invalid = "application/x-synthetic-unadmitted";
  const original = [...javascriptMimes];
  assert.ok(Object.isFrozen(javascriptMimes));
  assert.throws(() => javascriptMimes.push(invalid), TypeError);
  assert.throws(() => { javascriptMimes[0] = invalid; }, TypeError);
  assert.throws(() => { delete javascriptMimes[0]; }, TypeError);
  assert.deepEqual(javascriptMimes, original);
  const bytes = Buffer.from("fixture");
  const asset = { url: script, type: "script" };
  await assert.rejects(assertAssetResponse(new Response(bytes, { headers: { "content-type": invalid } }), bytes, asset), /asset MIME type/);
  const tag = [...elements(parseDocument('<script type="' + invalid + '" src="' + script + '"></script>'))].find(node => htmlElement(node, "script"));
  assert.equal(isExecutableScriptEntry(tag), false);
  for (const type of original) {
    const node = [...elements(parseDocument('<script type="' + type.toUpperCase() + '" src="' + script + '"></script>'))].find(item => htmlElement(item, "script"));
    assert.equal(isExecutableScriptEntry(node), true);
    await assertAssetResponse(new Response(bytes, { headers: { "content-type": type } }), bytes, asset);
  }
});

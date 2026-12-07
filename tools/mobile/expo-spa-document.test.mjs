import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertExpoSpaDocument, documentAssets, expoCliRequire } from "./expo-spa-document.mjs";

const page = { route: "merchant/", title: "بثواني — التاجر", body: "تسجيل الدخول أو الانضمام" };
const document = (body, title = page.title, attrs = 'lang="ar" dir="rtl"') =>
  '<html ' + attrs + '><head><title>' + title + '</title></head><body>' + body + '</body></html>';
const origin = "http://127.0.0.1:32123";
const script = "/_expo/static/js/web/index-abc.js";
const preload = ref => '<link rel="preload" href="' + ref + '" as="script"/>';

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

test("SPA assets include actual Expo JS preloads and styles, deduplicated", () => {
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

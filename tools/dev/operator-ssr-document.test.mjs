import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import React from "react";
import { renderToPipeableStream } from "react-dom/server";
import { assertHtmlDocument } from "./operator-ssr-document.mjs";

const page = { route: "operator/", title: "بثواني — المشغّل", body: "دخول المشغّل" };
const document = (body, title = page.title, attrs = 'lang="ar" dir="rtl"') =>
  '<html ' + attrs + '><head><title>' + title + '</title></head><body>' + body + '</body></html>';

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

import assert from "node:assert/strict";
import { test } from "node:test";
import { elements, htmlElement, isExecutableScriptEntry, javascriptMimes, parseDocument } from "./web-document.mjs";
import { documentAssets } from "../mobile/expo-spa-document.mjs";
import { assertAssetResponse } from "../mobile/verify-expo-web-http.mjs";

const origin = "http://127.0.0.1:32123";
const script = "/_expo/static/js/web/index-abc.js";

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

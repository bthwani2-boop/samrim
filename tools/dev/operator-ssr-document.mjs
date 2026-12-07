// Operator native SSR document proof; no Expo document, HTTP transport or host process ownership.
import assert from "node:assert/strict";
import { parse as parseJavaScript } from "@babel/parser";
import { attr, child, documentNodes, elements, htmlElement, parseDocument, scriptKind } from "./web-document.mjs";

// Text in metadata, embedded/replaced content and conditional fallback is
// not evidence of the document's own product content (WHATWG HTML rendering).
// This is deliberately structural, not a CSS/layout or hydration assertion.
const nonDocumentText = new Set([
  "head", "title", "script", "style", "template", "noscript", "noembed", "noframes",
  "iframe", "object", "audio", "video", "canvas", "datalist", "select", "option",
  "optgroup", "textarea", "rp",
]);

function documentTextChildren(node) {
  if (node.tagName && (!htmlElement(node, node.tagName) ||
    nonDocumentText.has(node.tagName) || attr(node, "hidden") !== undefined ||
    (htmlElement(node, "dialog") && attr(node, "open") === undefined))) return [];
  if (htmlElement(node, "details") && attr(node, "open") === undefined) {
    const summary = child(node, "summary");
    return summary ? [summary] : [];
  }
  return node.childNodes ?? [];
}

// Structural admission is shared by text and form-control evidence. This
// intentionally excludes CSS layout, computed accessibility and hydration.
function isDocumentContent(node) {
  for (let current = node; current.parentNode; current = current.parentNode) {
    if (!documentTextChildren(current.parentNode).includes(current)) return false;
  }
  return true;
}

export function bodyText(node) {
  // A caller may select a nested element (for example a recovery link).
  if (!isDocumentContent(node)) return "";
  function collect(current) {
    if (current.nodeName === "#text") return current.value;
    return documentTextChildren(current).map(collect).join(" ");
  }
  return collect(node);
}

function assertServerRendering(doc, route) {
  // React DOM 19.3 emits an immediate client boundary marker or a streamed
  // client-render instruction. Production omits diagnostic messages entirely.
  // A deliberate client-only boundary also cannot establish full SSR proof.
  const failure = route + ": React boundary requires client rendering";
  for (const node of documentNodes(doc)) {
    assert.ok(node.nodeName !== "#comment" || node.data !== "$!", failure);
    if (htmlElement(node, "template")) {
      assert.ok(attr(node, "data-rxi") === undefined || attr(node, "data-bid") === undefined, failure);
    }
    if (!htmlElement(node, "script") || scriptKind(node) !== "classic" || attr(node, "src") !== undefined) continue;
    const source = (node.childNodes ?? []).map(item => item.value ?? "").join("");
    if (!source.includes("$RX")) continue;
    // Parse only candidate instruction scripts; strings, comments and the
    // runtime's function definition are not an emitted client-render call.
    const program = parseJavaScript(source, { sourceType: "script" }).program;
    assert.ok(!program.body.some(statement => statement.type === "ExpressionStatement" &&
      statement.expression.type === "CallExpression" &&
      statement.expression.callee.type === "Identifier" && statement.expression.callee.name === "$RX"), failure);
  }
}

export function assertHtmlDocument(html, { body, title, route }) {
  const document = parseDocument(html);
  const root = child(document, "html");
  const rendered = root && child(root, "body");

  // The Arabic root supplies the inherited document language and direction.
  // Local mixed-direction content is valid; a second body-level owner is not.
  assert.ok(root?.sourceCodeLocation?.startTag && attr(root, "lang")?.toLowerCase() === "ar",
    route + ": missing Arabic document");
  assert.equal(attr(root, "dir")?.toLowerCase(), "rtl", route + ": missing RTL document");
  assert.ok(rendered?.sourceCodeLocation?.startTag, route + ": missing rendered body");
  assert.ok(attr(rendered, "dir") === undefined && attr(rendered, "lang") === undefined,
    route + ": body must inherit document direction or language without overrides");

  assertServerRendering(root, route);
  assert.ok(bodyText(rendered).includes(body), route + ": required product body text missing");
  const head = child(root, "head");
  const titles = [...elements(root)].filter(node => htmlElement(node, "title"));
  assert.ok(titles.length === 1 && titles[0].parentNode === head, route + ": wrong document title count or placement");
  const actualTitle = titles[0].childNodes?.map(item => item.value ?? "").join("");
  assert.ok(actualTitle?.trim(), route + ": empty document title");
  if (title !== undefined) assert.equal(actualTitle, title, route + ": wrong document title");
  assert.doesNotMatch(html, /Requiring unknown module|EXPO_UNKNOWN_MODULE/i,
    route + ": Metro module error in document");
  return root;
}

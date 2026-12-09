// Shared HTML structure and executable script semantics; no application or HTTP authority.
import assert from "node:assert/strict";
import { parse } from "parse5";

const htmlNamespace = "http://www.w3.org/1999/xhtml";
export const parseDocument = html => parse(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
export const htmlElement = (node, tag) => node.namespaceURI === htmlNamespace && node.tagName === tag;
export const child = (node, tag) => node.childNodes?.find(item => htmlElement(item, tag));
export const attr = (node, name) => node.attrs?.find(item => item.name === name && !item.namespace)?.value;

// A structural walk never enters inert HTML template or noscript contents.
function* documentNodes(node, htmlOnly = false) {
  if (htmlOnly && node.tagName && node.namespaceURI !== htmlNamespace) return;
  yield node;
  if (htmlElement(node, "template") || htmlElement(node, "noscript")) return;
  for (const item of node.childNodes ?? []) yield* documentNodes(item, htmlOnly);
}

export function* elements(node) {
  for (const item of documentNodes(node, true)) {
    if (item.tagName && !htmlElement(item, "template") && !htmlElement(item, "noscript")) yield item;
  }
}

// The document contract admits actual classic/module entry points, not fetch
// hints or inert data blocks. This is structural proof, not browser hydration.
export const javascriptMimes = Object.freeze([
  "application/ecmascript", "application/javascript", "application/x-ecmascript", "application/x-javascript",
  "text/ecmascript", "text/javascript", "text/javascript1.0", "text/javascript1.1",
  "text/javascript1.2", "text/javascript1.3", "text/javascript1.4", "text/javascript1.5",
  "text/jscript", "text/livescript", "text/x-ecmascript", "text/x-javascript",
]);
const asciiTrim = value => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");

export function scriptKind(element) {
  const type = attr(element, "type");
  const language = attr(element, "language");
  if (type === "" || (type === undefined && !language)) return "classic";
  const value = type ?? "text/" + language;
  if (javascriptMimes.includes(value.toLowerCase()) ||
      (type !== undefined && javascriptMimes.includes(asciiTrim(type).toLowerCase()))) return "classic";
  return value.toLowerCase() === "module" ? "module" : null;
}

// A supported script type alone does not establish a modern entry point.
// Keep type classification separate for asset and nonce admission, which
// must also inspect legacy fallback resources. This is structural evidence;
// it does not establish loading, execution success or browser hydration.
export function isExecutableScriptEntry(element) {
  const kind = scriptKind(element);
  if (!kind || (kind === "classic" && attr(element, "nomodule") !== undefined)) return false;
  // Neither generated application uses obsolete event-bound execution.
  if (attr(element, "for") !== undefined || attr(element, "event") !== undefined) return false;
  const src = attr(element, "src");
  if (src !== undefined) return asciiTrim(src).length > 0;
  // Parsed HTML script content is raw text; parse5 supplies an empty
  // childNodes array for an empty script, not an absent collection.
  return element.childNodes.some(node => node.value.trim().length > 0);
}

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

function isDocumentContent(node) {
  for (let current = node; current.parentNode; current = current.parentNode) {
    if (!documentTextChildren(current.parentNode).includes(current)) return false;
  }
  return true;
}

function bodyText(node) {
  if (!isDocumentContent(node)) return "";
  function collect(current) {
    if (current.nodeName === "#text") return current.value;
    return documentTextChildren(current).map(collect).join(" ");
  }
  return collect(node);
}

export function assertArabicHtmlDocument(html, { body, title, route }) {
  const document = parseDocument(html);
  const root = child(document, "html");
  const rendered = root && child(root, "body");

  assert.ok(root?.sourceCodeLocation?.startTag && attr(root, "lang")?.toLowerCase() === "ar",
    route + ": missing Arabic document");
  assert.equal(attr(root, "dir")?.toLowerCase(), "rtl", route + ": missing RTL document");
  assert.ok(rendered?.sourceCodeLocation?.startTag, route + ": missing rendered body");
  assert.ok(attr(rendered, "dir") === undefined && attr(rendered, "lang") === undefined,
    route + ": body must inherit document direction or language without overrides");

  if (body !== undefined) {
    assert.ok(bodyText(rendered).includes(body), route + ": required product body text missing");
  }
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

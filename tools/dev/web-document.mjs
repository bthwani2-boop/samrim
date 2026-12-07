// Shared HTML structure and executable script semantics; no application or HTTP authority.
import { parse } from "parse5";

const htmlNamespace = "http://www.w3.org/1999/xhtml";
export const parseDocument = html => parse(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
export const htmlElement = (node, tag) => node.namespaceURI === htmlNamespace && node.tagName === tag;
export const child = (node, tag) => node.childNodes?.find(item => htmlElement(item, tag));
export const attr = (node, name) => node.attrs?.find(item => item.name === name && !item.namespace)?.value;

// A structural walk never enters inert HTML template or noscript contents.
export function* documentNodes(node, htmlOnly = false) {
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

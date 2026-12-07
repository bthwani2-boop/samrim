// One native Expo SPA document contract, from authored template to emitted export.
// Source and export differ only in the native generated asset admission.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parse } from "parse5";
import { attr, child, elements, htmlElement, isExecutableScriptEntry, parseDocument, scriptKind } from "../dev/web-document.mjs";

const checkout = resolve(import.meta.dirname, "../..");
const surfaces = new Set(["customer", "merchant", "captain"]);
const fallbackText = "يجب تفعيل JavaScript لتشغيل التطبيق.";

export function expoCliRequire(app) {
  const appRequire = createRequire(join(app, "package.json"));
  const expoRequire = createRequire(appRequire.resolve("expo/package.json"));
  return createRequire(expoRequire.resolve("@expo/cli/package.json"));
}

const significant = node => (node?.childNodes ?? []).filter(item =>
  item.nodeName !== "#comment" && !(item.nodeName === "#text" && /^[\t\n\f\r ]*$/.test(item.value)));
const attributes = (node, allowed) => node.attrs.every(item => !item.namespace && allowed.includes(item.name));
const explicit = node => Boolean(node?.sourceCodeLocation?.startTag);
const textOnly = node => node.childNodes.every(item => item.nodeName === "#text");
const text = node => node.childNodes.map(item => item.value).join("").trim();

function nativeReset(name) {
  const cli = expoCliRequire(join(checkout, "apps", name));
  const template = parse(readFileSync(join(dirname(cli.resolve("@expo/cli/package.json")), "static", "template", "index.html"), "utf8"));
  const head = child(child(template, "html"), "head");
  const style = significant(head).find(node => htmlElement(node, "style") && attr(node, "id") === "expo-reset");
  assert.ok(style && textOnly(style), "SPA installed Expo reset source unavailable");
  return text(style);
}

function passiveMeta(node) {
  return attributes(node, ["charset", "name", "content", "http-equiv", "property"]) &&
    (attr(node, "http-equiv") === undefined || attr(node, "http-equiv").toLowerCase() === "x-ua-compatible");
}

function passiveLink(node) {
  return attributes(node, ["rel", "href", "type", "sizes", "media", "crossorigin"]) &&
    ["icon", "manifest", "apple-touch-icon"].includes(attr(node, "rel")?.toLowerCase());
}

function generatedLink(node) {
  const rel = attr(node, "rel"), as = attr(node, "as");
  return Boolean(attr(node, "href")?.startsWith("/_expo/static/")) &&
    ((rel === "stylesheet" && attributes(node, ["rel", "href"])) ||
     (rel === "preload" && ["script", "style"].includes(as) && attributes(node, ["rel", "href", "as"])) ||
     (rel === "modulepreload" && attributes(node, ["rel", "href"])));
}

function generatedEntry(node) {
  return htmlElement(node, "script") && attributes(node, ["src", "defer"]) &&
    attr(node, "defer") === "" && Boolean(attr(node, "src")?.startsWith("/_expo/static/")) &&
    node.childNodes.length === 0 && isExecutableScriptEntry(node);
}

export function assertExpoSpaDocument(html, { name, stage }) {
  assert.ok(surfaces.has(name) && ["source", "export"].includes(stage), "SPA unknown surface or document stage");
  const generated = stage === "export";
  const errors = [];
  const doc = parse(html, { sourceCodeLocationInfo: true, scriptingEnabled: false, onParseError: error => errors.push(error.code) });
  const top = significant(doc);
  const [doctype, root] = top;
  const [head, body, ...extra] = significant(root);
  assert.ok(!errors.length && top.length === 2 && doctype?.nodeName === "#documentType" &&
    doctype.name === "html" && !doctype.publicId && !doctype.systemId &&
    root && htmlElement(root, "html") && explicit(root) &&
    attributes(root, ["lang", "dir"]) && attr(root, "lang") === "ar" && attr(root, "dir") === "rtl" &&
    !extra.length && head && htmlElement(head, "head") && body && htmlElement(body, "body") &&
    explicit(head) && explicit(body) && attributes(head, []) && attributes(body, []),
    "SPA must provide one explicit Arabic RTL document");

  const nodes = significant(body);
  const mounts = nodes.filter(node => htmlElement(node, "div"));
  const fallbacks = nodes.filter(node => htmlElement(node, "noscript"));
  const entries = nodes.filter(node => generated && generatedEntry(node));
  const mount = mounts[0];
  assert.ok(mounts.length === 1 && explicit(mount) && attributes(mount, ["id"]) &&
    attr(mount, "id") === "root" && mount.childNodes.length === 0 && fallbacks.length <= 1 &&
    fallbacks.every(node => explicit(node) && attributes(node, []) && textOnly(node) && text(node) === fallbackText) &&
    nodes.length === mounts.length + fallbacks.length + entries.length && (!generated || entries.length > 0),
    "SPA must contain one empty native mount, the admitted fallback and only native generated entry scripts");

  const metadata = significant(head);
  const styles = metadata.filter(node => htmlElement(node, "style"));
  const titles = metadata.filter(node => htmlElement(node, "title"));
  assert.ok(styles.length <= 1 && titles.length <= 1 && metadata.every(node =>
    explicit(node) && (
      (htmlElement(node, "meta") && passiveMeta(node)) ||
      (htmlElement(node, "link") && (passiveLink(node) || (generated && generatedLink(node)))) ||
      (htmlElement(node, "title") && attributes(node, []) && textOnly(node)) ||
      (htmlElement(node, "style") && attributes(node, ["id"]) && attr(node, "id") === "expo-reset" && textOnly(node))
    )), "SPA must not introduce an additional document or executable presentation authority");

  if (styles.length) assert.equal(text(styles[0]), nativeReset(name), "SPA stylesheet must retain the installed Expo reset without overrides");
  if (name === "customer") {
    const robots = metadata.filter(node => htmlElement(node, "meta") && attr(node, "name")?.toLowerCase() === "robots");
    assert.ok(robots.length === 1 && attr(robots[0], "content") === "noindex, nofollow", "SPA must preserve pre-release indexing refusal (unapproved Customer indexing)");
  }
}

function sameOriginUrl(reference, base, origin, label) {
  const url = new URL(reference, base);
  assert.equal(url.origin, origin, label + ": external origin");
  assert.ok(!url.username && !url.password, label + ": credentials in URL");
  return url;
}

function assetReference(element) {
  if (htmlElement(element, "script")) {
    const src = attr(element, "src");
    if (src === undefined) return null;
    const kind = scriptKind(element);
    assert.ok(kind, "Nonexecutable script has an external src: " + src);
    // Generated Expo documents do not use obsolete event-bound script execution.
    assert.ok(attr(element, "for") === undefined && attr(element, "event") === undefined,
      "Legacy event-bound script is not an Expo entry: " + src);
    return { ref: src, type: "script", entry: isExecutableScriptEntry(element) };
  }
  if (!htmlElement(element, "link")) return null;
  const rel = new Set((attr(element, "rel") ?? "").toLowerCase().split(/\s+/));
  const as = attr(element, "as")?.toLowerCase();
  if (rel.has("modulepreload") || (rel.has("preload") && as === "script"))
    return { ref: attr(element, "href"), type: "script", entry: false };
  if (rel.has("stylesheet") || (rel.has("preload") && as === "style"))
    return { ref: attr(element, "href"), type: "style", entry: false };
  return null;
}

export function documentAssets(html, origin, route = "/") {
  const documentUrl = sameOriginUrl(route, origin, origin, route);
  const assets = new Map();
  let hasExecutableEntry = false;
  for (const element of elements(parseDocument(html))) {
    // Expo's export does not use a base override. Refuse altered URL resolution
    // instead of pretending a root-relative fetch proves what the browser sees.
    if (htmlElement(element, "base") && attr(element, "href") !== undefined) {
      assert.equal(sameOriginUrl(attr(element, "href"), documentUrl, origin, "Document base").href,
        documentUrl.href, "Unexpected document base override");
    }
    const reference = assetReference(element);
    if (!reference) continue;
    const { ref, type, entry } = reference;
    assert.ok(ref?.trim(), "Missing executable asset URL");
    const url = sameOriginUrl(ref, documentUrl, origin, "Asset " + ref);
    assert.equal(url.href, origin + url.pathname, "Unexpected asset query or fragment: " + ref);
    const pathname = decodeURIComponent(url.pathname);
    assert.match(pathname, /^\/_expo\/static\/[a-zA-Z0-9_./@()[\]-]+$/, "Unexpected executable asset path: " + ref);
    assert.ok(pathname.split("/").every(part => part !== "." && part !== ".."), "Invalid asset path");
    assert.ok(pathname.endsWith(type === "script" ? ".js" : ".css"), "Asset type/path mismatch: " + ref);
    assert.ok(!assets.has(url.pathname) || assets.get(url.pathname).type === type, "Conflicting asset types: " + ref);
    assets.set(url.pathname, { url: url.pathname, file: pathname.slice(1), type });
    hasExecutableEntry ||= entry;
  }
  assert.ok(hasExecutableEntry, "No executable JavaScript entry referenced by the Expo document");
  return [...assets.values()];
}

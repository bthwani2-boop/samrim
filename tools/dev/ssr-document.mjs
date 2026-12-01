// Shared structural HTTP/SSR admission; this does not establish browser hydration.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { parse as parseJavaScript } from "@babel/parser";
import { parse } from "parse5";

const htmlNamespace = "http://www.w3.org/1999/xhtml";
// Text in metadata, embedded/replaced content and conditional fallback is
// not evidence of the document's own product content (WHATWG HTML rendering).
// This is deliberately structural, not a CSS/layout or hydration assertion.
const nonDocumentText = new Set([
  "head", "title", "script", "style", "template", "noscript", "noembed", "noframes",
  "iframe", "object", "audio", "video", "canvas", "datalist", "select", "option",
  "optgroup", "textarea", "rp",
]);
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

function documentTextChildren(node) {
  if (node.tagName && (node.namespaceURI !== htmlNamespace ||
    nonDocumentText.has(node.tagName) || attr(node, "hidden") !== undefined ||
    (htmlElement(node, "dialog") && attr(node, "open") === undefined))) return [];
  if (htmlElement(node, "details") && attr(node, "open") === undefined) {
    const summary = child(node, "summary");
    return summary ? [summary] : [];
  }
  return node.childNodes ?? [];
}

export function bodyText(node) {
  // A caller may select a nested element (for example a recovery link).
  // Its entire ancestry must admit text, not just its local subtree.
  for (let current = node; current.parentNode; current = current.parentNode) {
    if (!documentTextChildren(current.parentNode).includes(current)) return "";
  }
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
  const doc = child(parseDocument(html), "html");
  assert.ok(doc?.sourceCodeLocation?.startTag && attr(doc, "lang")?.toLowerCase() === "ar",
    route + ": missing Arabic document");
  assert.equal(attr(doc, "dir")?.toLowerCase(), "rtl", route + ": missing RTL document");
  const head = child(doc, "head");
  const rendered = child(doc, "body");
  assert.ok(rendered?.sourceCodeLocation?.startTag, route + ": missing rendered body");
  assertServerRendering(doc, route);
  assert.ok(bodyText(rendered).includes(body), route + ": required product body text missing");
  if (title) {
    const titleNode = head && child(head, "title");
    assert.equal(titleNode?.childNodes?.map(item => item.value ?? "").join(""), title,
      route + ": wrong document title");
  }
  assert.doesNotMatch(html, /Requiring unknown module|EXPO_UNKNOWN_MODULE/i,
    route + ": Metro module error in document");
  return doc;
}

// The HTTP/SSR contract admits actual classic/module entry points, not fetch
// hints or inert data blocks. This is structural proof, not browser hydration.
export const javascriptMimes = new Set([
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
  if (javascriptMimes.has(value.toLowerCase()) ||
      (type !== undefined && javascriptMimes.has(asciiTrim(type).toLowerCase()))) return "classic";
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

// RFC 9110 media parameters are case-insensitive by name. These isolated
// application artifacts are UTF-8; a different or repeated charset cannot
// establish the same browser representation as Response.text().
function mediaTypeEssence(value) {
  const token = /[!#$%&'*+.^_\x60|~0-9A-Za-z-]+/y;
  const whitespace = /[\t ]*/y;
  const quoted = /"(?:[\t\x20\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"/y;
  let cursor = 0;
  function read(pattern) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(value);
    if (!match) return null;
    cursor = pattern.lastIndex;
    return match[0];
  }

  read(whitespace);
  const type = read(token);
  if (!type || value[cursor++] !== "/") return null;
  const subtype = read(token);
  if (!subtype) return null;
  const parameters = new Set();

  while (cursor < value.length) {
    read(whitespace);
    if (cursor === value.length) break;
    if (value[cursor++] !== ";") return null;
    read(whitespace);
    if (cursor === value.length || value[cursor] === ";") continue;
    const name = read(token)?.toLowerCase();
    if (!name || parameters.has(name) || value[cursor++] !== "=") return null;
    parameters.add(name);
    const raw = read(quoted) ?? read(token);
    if (!raw) return null;
    if (name === "charset") {
      const label = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\([\s\S])/g, "$1") : raw;
      try {
        if (new TextDecoder(label).encoding !== "utf-8") return null;
      } catch {
        return null;
      }
    }
  }
  return (type + "/" + subtype).toLowerCase();
}

export function mimeEssence(response) {
  const header = response.headers.get("content-type");
  if (header === null) return "";
  const essence = mediaTypeEssence(header);
  assert.ok(essence, "Invalid or combined Content-Type (MIME or UTF-8 charset)");
  return essence;
}
// Presentation-only smoke hosts must never inherit owner credentials, activation,
// proxy, Node preload, or other application configuration from the invoking shell.
const hostEnvironment = new Set([
  "PATH", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "LANG", "LC_ALL", "TZ",
  "CI", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "NUMBER_OF_PROCESSORS",
]);

// libuv on Windows copies missing required_vars from the parent into the
// child environment block. Explicit empty entries prevent inheritance of
// the unneeded account/domain metadata without admitting arbitrary values.
// https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c
const windowsBlankEnvironment = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "USERDOMAIN", "USERNAME"];

export function isolatedSsrEnvironment(source = process.env, mode = "production") {
  assert.ok(mode === "production" || mode === "development", "Unknown SSR mode");
  const environment = Object.fromEntries(Object.entries(source).filter(([name, value]) =>
    hostEnvironment.has(name.toUpperCase()) && typeof value === "string"));
  if (process.platform === "win32") {
    for (const name of windowsBlankEnvironment) environment[name] = "";
  }
  // Node propagates NODE_V8_COVERAGE even when omitted from a child env.
  // An explicit empty value prevents the isolated host from joining that coverage run.
  return { ...environment, NODE_V8_COVERAGE: "", NODE_ENV: mode, NEXT_TELEMETRY_DISABLED: "1",
    EXPO_NO_TELEMETRY: "1", EXPO_NO_DOTENV: "1" };
}

export function assertIsolatedSsrEnvironment(source, mode = "production") {
  const expected = isolatedSsrEnvironment(source, mode);
  assert.deepEqual(new Set(Object.keys(source)), new Set(Object.keys(expected)),
    "SSR worker environment is not isolated");
  for (const [name, value] of Object.entries(expected)) {
    assert.ok(source[name] === value, "Invalid isolated SSR setting: " + name);
  }
}

export function assertNoSsrEnvironmentFiles(app) {
  for (const name of [".env", ".env.local", ".env.production", ".env.production.local",
    ".env.development", ".env.development.local", ".env.test", ".env.test.local"]) {
    assert.ok(!existsSync(join(app, name)), "Owner-connected environment file is not admitted to isolated SSR: " + name);
  }
}

const singletonFields = new Set([
  "content-type", "location", "content-encoding", "content-security-policy",
  "content-security-policy-report-only", "x-frame-options", "x-content-type-options",
  "referrer-policy", "permissions-policy", "x-powered-by",
]);
const criticalTrailer = new Set([...singletonFields, "cache-control", "content-length", "transfer-encoding"]);
const responseLimit = 64 * 1024 * 1024;

// Native HTTP preserves field occurrences before Fetch/Headers can combine them.
// The caller receives only a complete, bounded response from an explicit loopback.
export async function requestSsr(reference, {
  method = "GET", headers, signal = AbortSignal.timeout(15000), maxBytes = responseLimit,
} = {}) {
  assert.ok(Number.isSafeInteger(maxBytes) && maxBytes >= 0 && maxBytes <= responseLimit,
    "Invalid SSR response limit");
  const url = new URL(reference);
  assert.ok(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port &&
    !url.username && !url.password && !url.hash, "SSR proof requires an explicit loopback HTTP endpoint");
  const message = await new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers, signal, agent: false }, resolve);
    request.once("error", reject);
    request.end();
  });
  try {
    const distinct = message.headersDistinct;
    const normalized = new Headers();
    for (const [name, values] of Object.entries(distinct)) {
      assert.ok(!singletonFields.has(name) || values.length === 1,
        "Multiple occurrences of HTTP singleton field: " + name);
      for (const value of values) normalized.append(name, value);
    }
    assert.ok(!normalized.has("content-encoding") || normalized.get("content-encoding") === "identity",
      "Unsupported SSR content coding");
    const chunks = [];
    let size = 0;
    for await (const chunk of message) {
      size += chunk.length;
      assert.ok(size <= maxBytes, "SSR response exceeds admitted size");
      chunks.push(chunk);
    }
    assert.ok(message.complete, "Incomplete SSR HTTP response");
    assert.ok(Object.keys(message.trailersDistinct).every(name => !criticalTrailer.has(name)),
      "Critical SSR response field in trailers");
    const status = message.statusCode;
    const body = method === "HEAD" || [204, 205, 304].includes(status) ? null : Buffer.concat(chunks, size);
    const response = new Response(body, { status, headers: normalized });
    const essence = mimeEssence(response);
    // The text-consuming assertions must not silently replace malformed bytes.
    if (body && (essence === "text/html" || essence === "application/json")) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(body);
      } catch {
        throw new Error("Invalid SSR UTF-8 response bytes");
      }
    }
    return response;
  } finally {
    message.destroy();
  }
}

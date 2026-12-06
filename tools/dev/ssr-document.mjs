// Shared structural HTTP/SSR admission; this does not establish browser hydration.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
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

// Structural admission is shared by text and form-control evidence. This
// intentionally excludes CSS layout, computed accessibility and hydration.
export function isDocumentContent(node) {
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

// The HTTP/SSR contract admits actual classic/module entry points, not fetch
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

// The isolated applications serve UTF-8. Admit one strict RFC 9110
// media representation, retaining the charset evidence needed for HTML.
function isUtf8(label) {
  try {
    return new TextDecoder(label).encoding === "utf-8";
  } catch {
    return false;
  }
}

function mediaType(value) {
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
  const parameters = new Map();

  while (cursor < value.length) {
    read(whitespace);
    if (cursor === value.length) break;
    if (value[cursor++] !== ";") return null;
    read(whitespace);
    if (cursor === value.length || value[cursor] === ";") continue;
    const name = read(token)?.toLowerCase();
    if (!name || parameters.has(name) || value[cursor++] !== "=") return null;
    const raw = read(quoted) ?? read(token);
    if (!raw) return null;
    parameters.set(name, raw.startsWith('"') ? raw.slice(1, -1).replace(/\\([\s\S])/g, "$1") : raw);
  }
  const charset = parameters.get("charset");
  if (charset !== undefined && !isUtf8(charset)) return null;
  return { essence: (type + "/" + subtype).toLowerCase(), explicitUtf8: charset !== undefined };
}

function admittedMedia(response) {
  const header = response.headers.get("content-type");
  if (header === null) return { essence: "", explicitUtf8: false };
  const media = mediaType(header);
  assert.ok(media, "Invalid or combined Content-Type (MIME or UTF-8 charset)");
  return media;
}

export function mimeEssence(response) {
  return admittedMedia(response).essence;
}

// HTML transport metadata takes precedence over in-document declarations,
// except a BOM. Expo's native server omits the transport charset: its actual
// root documents declare a canonical early UTF-8 meta in the head. Require
// that structural evidence within HTML's first 1024 bytes, not guessed
// encoding or a permissive browser-default emulation.
function assertHtmlEncoding(bytes, explicitUtf8) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf || explicitUtf8) return;
  const prefix = bytes.subarray(0, 1024).toString("utf8");
  const doc = child(parseDocument(prefix), "html");
  const head = doc && child(doc, "head");
  const declarations = doc ? [...elements(doc)].filter(node => htmlElement(node, "meta") &&
    (attr(node, "charset") !== undefined || attr(node, "http-equiv")?.toLowerCase() === "content-type")) : [];
  const [meta] = declarations;
  const tag = meta?.sourceCodeLocation?.startTag;
  assert.ok(declarations.length === 1 && meta.parentNode === head &&
    head?.sourceCodeLocation?.startTag && tag &&
    attr(meta, "http-equiv") === undefined && isUtf8(attr(meta, "charset")) &&
    /^[\t\n\f\r ]*$/.test(prefix.slice(head.sourceCodeLocation.startTag.endOffset, tag.startOffset)),
  "SSR HTML requires an explicit UTF-8 transport charset, BOM, or canonical early head declaration");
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

const ssrEnvironmentFiles = new Set([
  ".env", ".env.local", ".env.production", ".env.production.local",
  ".env.development", ".env.development.local", ".env.test", ".env.test.local",
]);

export function assertNoSsrEnvironmentFiles(app) {
  // Enumerate the directory once. Missing or unreadable directories fail
  // closed; dangling links and nonregular entries cannot masquerade as absence.
  for (const entry of readdirSync(app)) {
    const name = process.platform === "win32" ? entry.toLowerCase() : entry;
    assert.ok(!ssrEnvironmentFiles.has(name), "Owner-connected environment file is not admitted to isolated SSR: " + entry);
  }
}

const singletonFields = new Set([
  "content-type", "location", "content-encoding", "content-length", "transfer-encoding",
  "content-security-policy", "content-security-policy-report-only", "x-frame-options",
  "x-content-type-options", "referrer-policy", "permissions-policy", "x-powered-by",
]);
const criticalTrailer = new Set([...singletonFields, "cache-control"]);
const responseLimit = 64 * 1024 * 1024;

// Native HTTP owns parsing and chunk decoding; admit its complete response
// before constructing Fetch's normalized representation. RFC 9110 §§8.6,
// 9.3.2, 15.3.6 and RFC 9112 §§6.1, 6.3 distinguish metadata from content.
export async function requestSsr(reference, {
  method = "GET", headers, signal = AbortSignal.timeout(15000), maxBytes = responseLimit,
} = {}) {
  assert.ok(Number.isSafeInteger(maxBytes) && maxBytes >= 0 && maxBytes <= responseLimit,
    "Invalid SSR response limit");
  const url = new URL(reference);
  assert.ok(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port &&
    !url.username && !url.password && !url.hash, "SSR proof requires an explicit loopback HTTP endpoint");
  // This transport admits complete HTTP representations, never a tunnel or
  // switched protocol. Node emits upgrade instead of response for HTTP 101.
  // Reject that terminal path and own the detached socket's disposal.
  assert.ok(method.toUpperCase() !== "CONNECT", "SSR CONNECT is not admitted");
  const message = await new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers, signal, agent: false });
    request.once("response", resolve);
    request.once("error", reject);
    request.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("SSR protocol upgrade is not admitted"));
    });
    // Close before a final response is failure; after response, the
    // settled promise is unchanged and the body reader owns completion.
    request.once("close", () => reject(new Error("SSR HTTP request closed before final response")));
    request.end();
  });
  try {
    const status = message.statusCode;
    const distinct = message.headersDistinct;
    const normalized = new Headers();
    for (const [name, values] of Object.entries(distinct)) {
      assert.ok(!singletonFields.has(name) || values.length === 1,
        "Multiple occurrences of HTTP singleton field: " + name);
      for (const value of values) normalized.append(name, value);
    }
    const contentLength = normalized.get("content-length");
    const transferEncoding = normalized.get("transfer-encoding");
    const contentEncoding = normalized.get("content-encoding");
    const metadataOnly = method.toUpperCase() === "HEAD" || status === 304;
    const bodyless = metadataOnly || status === 204 || status === 205;

    // HEAD and 304 may carry metadata for a hypothetical representation.
    // 204 forbids both framing fields; 205 may frame only empty content.
    assert.ok(status !== 204 || (contentLength === null && transferEncoding === null),
      "Invalid SSR 204 response framing");
    assert.ok(status !== 205 || contentLength === null || /^0+$/.test(contentLength),
      "Invalid SSR 205 content length");
    assert.ok(contentLength === null || transferEncoding === null,
      "Conflicting SSR response framing");
    assert.ok(transferEncoding === null || transferEncoding.toLowerCase() === "chunked",
      "Unsupported SSR transfer coding");
    assert.ok(contentEncoding === null || contentEncoding === "identity",
      "Unsupported SSR content coding");

    const chunks = [];
    let size = 0;
    for await (const chunk of message) {
      assert.ok(!bodyless || chunk.length === 0, "Unexpected content in bodyless SSR response");
      size += chunk.length;
      assert.ok(size <= maxBytes, "SSR response exceeds admitted size");
      chunks.push(chunk);
    }
    assert.ok(message.complete, "Incomplete SSR HTTP response");
    assert.ok(metadataOnly || contentLength === null || Number(contentLength) === size,
      "Inconsistent SSR response framing");
    assert.ok(Object.keys(message.trailersDistinct).every(name => !criticalTrailer.has(name)),
      "Critical SSR response field in trailers");

    const body = bodyless ? null : Buffer.concat(chunks, size);
    const response = new Response(body, { status, headers: normalized });
    const media = admittedMedia(response);
    // Reject invalid bytes before any consumer can silently replace them.
    if (body && (media.essence === "text/html" || media.essence === "application/json")) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(body);
      } catch {
        throw new Error("Invalid SSR UTF-8 response bytes");
      }
      if (media.essence === "text/html") assertHtmlEncoding(body, media.explicitUtf8);
    }
    return response;
  } finally {
    message.destroy();
  }
}

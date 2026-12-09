// Shared bounded native loopback HTTP proof for both Expo and Operator.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { attr, child, elements, htmlElement, parseDocument } from "./web-document.mjs";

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
  "Web HTTP HTML requires an explicit UTF-8 transport charset, BOM, or canonical early head declaration");
}

const singletonFields = new Set([
  "content-type", "location", "content-encoding", "content-length", "transfer-encoding",
  "content-security-policy", "content-security-policy-report-only", "x-frame-options",
  "x-content-type-options", "referrer-policy", "permissions-policy", "x-powered-by",
]);
const criticalTrailer = new Set([...singletonFields, "cache-control"]);
const responseLimit = 64 * 1024 * 1024;
const fieldSectionLimit = 16 * 1024;

// Native HTTP owns parsing and chunk decoding; admit its complete response
// before constructing Fetch's normalized representation. RFC 9110 §§8.6,
// 9.3.2, 15.3.6 and RFC 9112 §§6.1, 6.3 distinguish metadata from content.
export async function requestWebHttp(reference, {
  method = "GET", headers, signal = AbortSignal.timeout(15000), maxBytes = responseLimit,
} = {}) {
  assert.ok(Number.isSafeInteger(maxBytes) && maxBytes >= 0 && maxBytes <= responseLimit,
    "Invalid Web HTTP response limit");
  const url = new URL(reference);
  assert.ok(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port &&
    !url.username && !url.password && !url.hash, "Web HTTP proof requires an explicit loopback HTTP endpoint");
  // This transport admits complete HTTP representations, never a tunnel or
  // switched protocol. Node emits upgrade instead of response for HTTP 101.
  // Reject that terminal path and own the detached socket's disposal.
  assert.ok(method.toUpperCase() !== "CONNECT", "Web HTTP CONNECT is not admitted");
  // A response event is only the beginning of admission. A native parser
  // error may arrive after the headers and even after message.complete.
  // Publish only after both the representation and the native request
  // have completed; the one request owns every rejection path.
  return new Promise((resolve, reject) => {
    // Bound the native parser by bytes, not its lossy default field-count
    // cap: a truncated field section can conceal a conflicting singleton
    // or critical trailer before any application admission sees it.
    const request = httpRequest(url, {
      method, headers, signal, agent: false, maxHeaderSize: fieldSectionLimit,
    });
    request.maxHeadersCount = 0;
    let received = false;
    let closed = false;
    let admitted;
    const publish = () => {
      if (closed && admitted !== undefined) resolve(admitted);
    };
    request.once("response", async message => {
      received = true;
      try {
        admitted = await admitResponse(message, method, maxBytes);
        publish();
      } catch (error) {
        reject(error);
      }
    });
    request.once("error", reject);
    request.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("Web HTTP protocol upgrade is not admitted"));
    });
    request.once("close", () => {
      closed = true;
      if (!received) reject(new Error("Web HTTP HTTP request closed before final response"));
      else publish();
    });
    request.end();
  });
}

async function admitResponse(message, method, maxBytes) {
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
      "Invalid Web HTTP 204 response framing");
    assert.ok(status !== 205 || contentLength === null || /^0+$/.test(contentLength),
      "Invalid Web HTTP 205 content length");
    assert.ok(contentLength === null || transferEncoding === null,
      "Conflicting Web HTTP response framing");
    assert.ok(transferEncoding === null || transferEncoding.toLowerCase() === "chunked",
      "Unsupported Web HTTP transfer coding");
    assert.ok(contentEncoding === null || contentEncoding === "identity",
      "Unsupported Web HTTP content coding");

    const chunks = [];
    let size = 0;
    for await (const chunk of message) {
      assert.ok(!bodyless || chunk.length === 0, "Unexpected content in bodyless Web HTTP response");
      size += chunk.length;
      assert.ok(size <= maxBytes, "Web HTTP response exceeds admitted size");
      chunks.push(chunk);
    }
    assert.ok(message.complete, "Incomplete Web HTTP HTTP response");
    assert.ok(metadataOnly || contentLength === null || Number(contentLength) === size,
      "Inconsistent Web HTTP response framing");
    assert.ok(Object.keys(message.trailersDistinct).every(name => !criticalTrailer.has(name)),
      "Critical Web HTTP response field in trailers");

    const body = bodyless ? null : Buffer.concat(chunks, size);
    const response = new Response(body, { status, headers: normalized });
    const media = admittedMedia(response);
    // Reject invalid bytes before any consumer can silently replace them.
    if (body && (media.essence === "text/html" || media.essence === "application/json")) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(body);
      } catch {
        throw new Error("Invalid Web HTTP UTF-8 response bytes");
      }
      if (media.essence === "text/html") assertHtmlEncoding(body, media.explicitUtf8);
    }
    return response;
  } finally {
    message.destroy();
  }
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { test } from "node:test";
import { assertAssetResponse } from "../mobile/verify-expo-web-http.mjs";
import { assertArabicHtmlDocument } from "./web-document.mjs";
import { mimeEssence, requestWebHttp } from "./web-http.mjs";

const script = "/_expo/static/js/web/index-abc.js";

test("shared Web HTTP media admission rejects malformed or combined Content-Type fields", () => {
  for (const [header, essence] of [
    ["text/html", "text/html"],
    ["Text/HTML;Charset=\"utf-8\"", "text/html"],
    ["application/javascript; charset=utf-8", "application/javascript"],
    ["text/css; extension=\"a,b; c\"", "text/css"],
    ["text/html; extension=\"a\\\"b\"", "text/html"],
    ["text/html; ; charset=utf-8", "text/html"],
    ["text/html; extension=\" \\t!#[\\u0080\"", "text/html"],
    ["text/html; extension=\"a\\\\\\tb\"", "text/html"],
    ["text/html; extension=\"a\\\\\\u0080b\"", "text/html"],
  ]) assert.equal(mimeEssence(new Response(null, { headers: { "content-type": header } })), essence);
  assert.equal(mimeEssence(new Response(null)), "");
  assert.equal(mimeEssence({ headers: { get: () => "text/html " } }), "text/html");
  assert.equal(mimeEssence(new Response(null, { headers: { "content-type": "text/html;" } })), "text/html");
  assert.equal(mimeEssence(new Response(null, { headers: { "content-type": `text/html${";".repeat(4096)}` } })), "text/html");
  for (const header of [
    "text/html; charset=utf-8, application/json",
    "text/",
    "text/html; charset=\"utf-8\", text/plain",
    "text/html; charset=utf-8, text/html; charset=utf-8",
    "text/html, text/html",
    "text/html; charset",
    "text/html; charset=",
    "text/html; charset=\"utf-8",
    "text/html; charset=\"utf-8\" trailing",
    "text/html; charset =utf-8",
    "text /html",
  ]) assert.throws(() => mimeEssence(new Response(null, { headers: { "content-type": header } })), undefined, header);
});

test("Web HTTP admits only unambiguous UTF-8 text on the actual HTTP boundary", async () => {
  const arabic = "بثواني";
  const document = '<html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>بثواني</title></head><body>' + arabic + '</body></html>';
  const server = createServer((request, response) => {
    const cases = {
      "/valid": ["text/html; Charset=\"UTF-8\"", Buffer.from(document)],
      "/legacy": ["text/html; charset=windows-1252", Buffer.from(document)],
      "/duplicate": ["text/html; charset=utf-8; CHARSET=windows-1252", Buffer.from(document)],
      "/same": ["text/html; charset=utf-8; CHARSET=utf-8", Buffer.from(document)],
      "/bad-utf8": ["text/html; charset=utf-8", Buffer.concat([Buffer.from(document), Buffer.from([0xc0, 0xaf])])],
      "/bad-json": ["application/json", Buffer.from([0x22, 0xff, 0x22])],
      "/meta": ["text/html", Buffer.from(document)],
      "/bom": ["text/html", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(document.replace('<meta charset="utf-8">', ''))])],
      "/missing-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', ''))],
      "/wrong-meta": ["text/html", Buffer.from(document.replace('charset="utf-8"', 'charset="windows-1252"'))],
      "/late-meta": ["text/html", Buffer.from(document.replace("<head>", "<head>" + " ".repeat(1024)))],
      "/comment-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', '<!--<meta charset="utf-8">-->'))],
      "/conflicting-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', '<meta charset="windows-1252"><meta charset="utf-8">'))],
      "/legacy-meta": ["text/html", Buffer.from(document.replace('<meta charset="utf-8">', '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><meta charset="utf-8">'))],
    };
    const [media, bytes] = cases[request.url];
    response.setHeader("Content-Type", media);
    response.end(bytes);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    for (const route of ["/valid", "/meta", "/bom"]) {
      const good = await requestWebHttp(base + route);
      assertArabicHtmlDocument(await good.text(), { body: arabic, route });
    }
    for (const route of ["/legacy", "/duplicate", "/same", "/bad-utf8", "/bad-json", "/missing-meta", "/wrong-meta", "/late-meta", "/comment-meta", "/conflicting-meta", "/legacy-meta"]) {
      await assert.rejects(() => requestWebHttp(base + route), /Content-Type|UTF-8/, route);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("shared Web HTTP MIME admission rejects adversarial empty parameters within a bounded time", () => {
  const moduleUrl = new URL("./web-http.mjs", import.meta.url).href;
  const source = [
    'import assert from "node:assert/strict";',
    'import { performance } from "node:perf_hooks";',
    `import { mimeEssence } from ${JSON.stringify(moduleUrl)};`,
    'const header = "!/!;" + "\\t;".repeat(24) + "!";',
    'const response = new Response(null, { headers: { "content-type": header } });',
    'assert.equal(response.headers.get("content-type"), header);',
    'assert.throws(() => mimeEssence(response), /Invalid or combined Content-Type/);',
    'const timings = [];',
    'for (const size of [1000, 4000, 12000]) {',
    '  const value = "text/html;" + " ".repeat(size) + ",";',
    '  const response = new Response(null, { headers: { "content-type": value } });',
    '  assert.equal(response.headers.get("content-type"), value);',
    '  const started = performance.now();',
    '  assert.throws(() => mimeEssence(response), /Invalid or combined Content-Type/);',
    '  timings.push(performance.now() - started);',
    '}',
    'assert.ok(timings[2] <= timings[0] * 24 + 5, JSON.stringify(timings));',
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: process.cwd(), encoding: "utf8", timeout: 2000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
});

test("native Web HTTP transport rejects singleton duplicates before field normalization", async () => {
  const asset = { url: script, file: script.slice(1), type: "script" };
  const bytes = Buffer.from("console.log('compiled');");
  const server = createServer((request, response) => {
    switch (request.url) {
      case "/valid":
        response.setHeader("Content-Type", "application/javascript; charset=utf-8");
        break;
      case "/quoted":
        response.setHeader("Content-Type", 'application/javascript; extension="a, b"');
        break;
      case "/split":
        response.setHeader("Content-Type", ['application/javascript; extension="a', 'b"']);
        break;
      case "/identical":
        response.setHeader("Content-Type", ["application/javascript", "application/javascript"]);
        break;
      case "/combined":
        response.setHeader("Content-Type", "application/javascript; charset=utf-8, text/html");
        break;
      case "/redirect":
        response.writeHead(302, { Location: "/" });
        response.end();
        return;
      case "/duplicate-location":
        response.writeHead(302, { Location: ["/", "/"] });
        response.end();
        return;
      case "/empty":
        response.writeHead(204);
        response.end();
        return;
      case "/interrupted":
        response.writeHead(200, { "Content-Type": "application/javascript", "Content-Length": bytes.length + 100 });
        response.write(bytes);
        response.destroy();
        return;
      case "/hang":
        return;
      default:
        response.setHeader("Content-Type", ["application/javascript; charset=utf-8", "text/html"]);
    }
    response.end(bytes);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    for (const route of ["/valid", "/quoted"]) {
      await assertAssetResponse(await requestWebHttp(base + route), bytes, asset);
    }
    for (const route of ["/invalid", "/split", "/identical", "/duplicate-location"]) {
      await assert.rejects(() => requestWebHttp(base + route), /singleton field/);
    }
    await assert.rejects(() => requestWebHttp(base + "/combined"), /Content-Type/);
    const redirect = await requestWebHttp(base + "/redirect");
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/");
    const empty = await requestWebHttp(base + "/empty");
    assert.equal(empty.status, 204);
    assert.equal((await empty.arrayBuffer()).byteLength, 0);
    const head = await requestWebHttp(base + "/valid", { method: "HEAD" });
    assert.equal(mimeEssence(head), "application/javascript");
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    await assert.rejects(() => requestWebHttp(base + "/interrupted"));
    await assert.rejects(() => requestWebHttp(base + "/hang", { signal: AbortSignal.timeout(50) }));
    for (const invalid of [
      "https://127.0.0.1:32123/",
      "http://example.invalid:32123/",
      "http://127.0.0.1/",
      "http://user@127.0.0.1:32123/",
      "http://127.0.0.1:32123/#fragment",
    ]) await assert.rejects(() => requestWebHttp(invalid), /loopback HTTP endpoint/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("real loopback rejects oversized bodies, duplicate security fields and late metadata", async t => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/duplicate") res.setHeader("X-Frame-Options", ["DENY", "DENY"]);
    if (req.url === "/trailer") {
      res.setHeader("Trailer", "Content-Security-Policy");
      res.write("html");
      res.addTrailers({ "Content-Security-Policy": "script-src *" });
    }
    if (req.url === "/encoding") res.setHeader("Content-Encoding", "gzip");
    res.end("123456789");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  assert.equal(await (await requestWebHttp(base, { maxBytes: 9 })).text(), "123456789");
  await assert.rejects(requestWebHttp(base, { maxBytes: 8 }), /exceeds admitted size/);
  await assert.rejects(requestWebHttp(base + "/duplicate"), /Multiple occurrences/);
  await assert.rejects(requestWebHttp(base + "/trailer"), /Critical Web HTTP response field/);
  await assert.rejects(requestWebHttp(base + "/encoding"), /Unsupported Web HTTP content coding/);
  await assert.rejects(requestWebHttp(base, { maxBytes: -1 }), /Invalid Web HTTP response limit/);
});

test("shared Web HTTP transport admits only consistent HTTP response framing", async t => {
  const server = createServer((req, res) => {
    switch (req.url) {
      case "/no-content": res.writeHead(204); res.end(); break;
      case "/no-content-length": res.writeHead(204, { "Content-Length": "0" }); res.end(); break;
      case "/no-content-transfer": res.writeHead(204, { "Transfer-Encoding": "chunked" }); res.end(); break;
      case "/reset": res.writeHead(205, { "Content-Length": "0" }); res.end(); break;
      case "/reset-chunked": res.writeHead(205, { "Transfer-Encoding": "chunked" }); res.end(); break;
      case "/reset-content": res.writeHead(205, { "Content-Length": "4" }); res.end("body"); break;
      case "/reset-content-chunked": res.writeHead(205, { "Transfer-Encoding": "chunked" }); res.end("body"); break;
      case "/not-modified": res.writeHead(304, { "Content-Length": "4" }); res.end(); break;
      case "/unsupported-transfer": res.writeHead(200, { "Transfer-Encoding": "gzip, chunked" }); res.end("body"); break;
      default: res.writeHead(200, { "Content-Length": "4" }); res.end("body");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  const base = "http://127.0.0.1:" + server.address().port;
  for (const [route, status] of [["/no-content", 204], ["/reset", 205], ["/reset-chunked", 205], ["/not-modified", 304]]) {
    const response = await requestWebHttp(base + route, { maxBytes: 0 });
    assert.equal(response.status, status);
    assert.equal((await response.arrayBuffer()).byteLength, 0);
  }
  const head = await requestWebHttp(base + "/", { method: "HEAD", maxBytes: 0 });
  assert.equal(head.headers.get("content-length"), "4");
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(await (await requestWebHttp(base + "/")).text(), "body");
  assert.equal(await (await requestWebHttp(base + "/", { method: "POST" })).text(), "body");
  for (const [route, expected] of [
    ["/no-content-length", /Invalid Web HTTP 204 response framing/],
    ["/no-content-transfer", /Invalid Web HTTP 204 response framing/],
    ["/reset-content", /Invalid Web HTTP 205 content length/],
    ["/reset-content-chunked", /Unexpected content in bodyless Web HTTP response/],
    ["/unsupported-transfer", /Unsupported Web HTTP transfer coding/],
  ]) {
    await t.test(route, async () => {
      await assert.rejects(() => requestWebHttp(base + route), expected);
    });
  }
});

test("shared Web HTTP transport settles every response transition and closes rejected sockets", { timeout: 10000 }, async t => {
  const sockets = new Set();
  const requests = [];
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let received = "";
    socket.on("data", chunk => {
      received += chunk.toString("ascii");
      if (!received.includes("\r\n\r\n")) return;
      socket.removeAllListeners("data");
      const [method, route] = received.split(" ");
      requests.push([method, route]);
      const ok = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
      const upgrade = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
      switch (route) {
        case "/upgrade": socket.write(upgrade + "not HTTP"); break;
        case "/upgrade-close": socket.end(upgrade); break;
        case "/interim": socket.end("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\n\r\n" + ok); break;
        case "/interim-close": socket.end("HTTP/1.1 103 Early Hints\r\n\r\n"); break;
        case "/silent": break;
        case "/partial": socket.write("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nx"); break;
        case "/close": socket.destroy(); break;
        default: socket.end(ok);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  const base = "http://127.0.0.1:" + server.address().port;
  async function bounded(operation) {
    let timer;
    try {
      return await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("fixture deadline exceeded: Web HTTP request did not settle")), 1500);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }
  for (const route of ["/upgrade", "/upgrade-close"]) {
    await assert.rejects(() => bounded(requestWebHttp(base + route, { signal: AbortSignal.timeout(250) })),
      /Web HTTP protocol upgrade is not admitted/, route);
  }
  for (const route of ["/interim-close", "/close", "/silent", "/partial"]) {
    await assert.rejects(() => bounded(requestWebHttp(base + route, { signal: AbortSignal.timeout(250) })),
      error => !error.message.includes("fixture deadline exceeded"), route);
  }
  const count = requests.length;
  await assert.rejects(() => bounded(requestWebHttp(base, { method: "connect", signal: AbortSignal.timeout(250) })),
    /Web HTTP CONNECT is not admitted/);
  assert.equal(requests.length, count, "CONNECT must not reach the server");
  assert.equal(await (await bounded(requestWebHttp(base + "/interim"))).text(), "ok");
  assert.equal(await (await bounded(requestWebHttp(base + "/"))).text(), "ok");
  const deadline = Date.now() + 1000;
  while (sockets.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sockets.size, 0, "all response and rejected transport sockets must close");
});

test("Web HTTP admits complete field sections or rejects them without silent count truncation", async t => {
  const padding = "X: a\r\n".repeat(2001);
  const singleton = "X-Frame-Options: DENY\r\n";
  const duplicate = "X-Frame-Options: SAMEORIGIN\r\n";
  const header = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n";
  const chunked = "HTTP/1.1 200 OK\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n";
  const responses = new Map([
    ["/complete", header + padding + singleton + "X-Late: retained\r\n\r\nok"],
    ["/split-duplicate", header + singleton + padding + duplicate + "\r\nok"],
    ["/late-duplicate", header + padding + singleton + duplicate + "\r\nok"],
    ["/late-media", header + padding + "Content-Type: text/html, text/plain\r\n\r\nok"],
    ["/late-coding", header + padding + "Content-Encoding: gzip\r\n\r\nok"],
    ["/late-trailer", chunked + padding + "X-Frame-Options: DENY\r\n\r\n"],
    ["/oversize", header + "X-Large: " + "a".repeat(16 * 1024) + "\r\n\r\nok"],
  ]);
  const server = createTcpServer(socket => {
    socket.once("data", bytes => {
      const route = bytes.toString("ascii").split(" ")[1];
      socket.end(responses.get(route));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const complete = await requestWebHttp(base + "/complete");
  assert.equal(complete.headers.get("x-frame-options"), "DENY");
  assert.equal(complete.headers.get("x-late"), "retained");
  assert.equal(await complete.text(), "ok");
  for (const [route, expected] of [
    ["/split-duplicate", /Multiple occurrences/],
    ["/late-duplicate", /Multiple occurrences/],
    ["/late-media", /Content-Type/],
    ["/late-coding", /Unsupported Web HTTP content coding/],
    ["/late-trailer", /Critical Web HTTP response field/],
    ["/oversize", /Header overflow/i],
  ]) await assert.rejects(() => requestWebHttp(base + route), expected, route);
});

test("Web HTTP cannot publish a successful response when the native request reports a terminal parse error", async t => {
  const framed = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
  const empty = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
  const chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nok\r\n0\r\n\r\n";
  const head = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n";
  const responses = new Map([
    ["/valid", framed], ["/valid-empty", empty], ["/valid-chunked", chunked], ["/valid-head", head],
    ["/trailing", framed + "extra"], ["/trailing-empty", empty + "extra"],
    ["/trailing-chunked", chunked + "extra"], ["/trailing-head", head + "extra"],
  ]);
  const server = createTcpServer(socket => {
    socket.once("data", bytes => {
      socket.end(responses.get(bytes.toString("ascii").split(" ")[1]));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [path, method, expected] of [
    ["/valid", "GET", "ok"], ["/valid-empty", "GET", ""],
    ["/valid-chunked", "GET", "ok"], ["/valid-head", "HEAD", ""],
  ]) assert.equal(await (await requestWebHttp(base + path, { method })).text(), expected);
  for (const [path, method] of [
    ["/trailing", "GET"], ["/trailing-empty", "GET"],
    ["/trailing-chunked", "GET"], ["/trailing-head", "HEAD"],
  ]) await assert.rejects(() => requestWebHttp(base + path, { method }), { code: "HPE_CLOSED_CONNECTION" }, path);
});

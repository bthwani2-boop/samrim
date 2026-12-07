#!/usr/bin/env node
// Production-export acceptance for native Expo single-page output.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertIsolatedSsrEnvironment, assertNoSsrEnvironmentFiles, attr, child, elements, htmlElement, isExecutableScriptEntry, isolatedSsrEnvironment, javascriptMimes, mimeEssence, parseDocument, requestSsr, scriptKind } from "../dev/ssr-document.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const timeout = 15000;
const retiredRoutes = ["/lab", "/foundation", "/health", "/not-a-real-application-route"];
const hosts = [
  {
    name: "customer",
    documentRoutes: ["/home", "/stores", "/?mode=offers", "/stores?mode=offers", "/account", "/orders", "/orders/example", "/addresses", "/addresses/example", "/cart/store-a", "/checkout", "/multi-store-checkout", "/notifications", "/login", "/verification", "/wallet", "/store/store-a", "/storefront/store-a"],
    retiredRoutes: ["/wallet-cash-in", "/discovery-content/example"],
    absentApiRoutes: ["/api/customer-auth", ...["addresses", "cart", "cart-estimate", "carts", "checkout-composition", "checkout-intent", "checkout-review", "favorite-stores", "notifications", "serviceability", "wallet", "wallet-order-payment", "wallet-transactions"].map(route => "/api/customer-auth/" + route)],
  },
  {
    name: "merchant",
    documentRoutes: ["/apply", "/home", "/orders", "/products", "/products/quick-prices", "/wallet", "/more", "/store", "/account", "/employees", "/insights", "/activate", "/setup"],
    retiredRoutes: ["/orders/example", "/products/example", "/products/import", "/products/export", "/onboarding", "/promotions", "/store/profile", "/store/availability", "/store/captains", "/store/agreements", "/store/public-link", "/store/team", "/activity", "/notifications"],
    absentApiRoutes: ["/api/admission"],
  },
  {
    name: "captain",
    developmentOnly: true,
    documentRoutes: ["/join", "/home", "/wallet", "/account", "/notifications"],
    retiredRoutes: ["/deliveries", "/delivery/example", "/offers"],
    absentApiRoutes: [],
  },
];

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

export async function assertAssetResponse(response, expected, asset) {
  assert.equal(response.status, 200, asset.url + ": asset HTTP status");
  const mime = mimeEssence(response);
  assert.ok(asset.type === "script" ? javascriptMimes.includes(mime) : mime === "text/css", asset.url + ": asset MIME type");
  assert.ok(expected.length > 0, asset.url + ": empty exported asset");
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), asset.url + ": served bytes differ from export");
}

function expoCliRequire(app) {
  const appRequire = createRequire(path.join(app, "package.json"));
  const expoRequire = createRequire(appRequire.resolve("expo/package.json"));
  return createRequire(expoRequire.resolve("@expo/cli/package.json"));
}

// The native single-page template contains one empty mount, an optional
// fixed no-JavaScript message, and Expo's external deferred entry scripts.
// Text visibility is not an empty-shell contract: hidden controls and inert
// markup can still serialize data into the public document.
export function assertSpaDocument(html, name) {
  const doc = parseDocument(html);
  const root = child(doc, "html");
  const body = root && child(root, "body");
  assert.ok(root?.sourceCodeLocation?.startTag && body?.sourceCodeLocation?.startTag &&
    attr(root, "lang") === "ar" && attr(root, "dir") === "rtl", "SPA Arabic RTL document required");
  assert.equal(body.attrs.length, 0, "SPA body must be the unadorned native shell");
  if (name === "customer") {
    const robots = [...elements(child(root, "head"))].filter(node => htmlElement(node, "meta") && attr(node, "name")?.toLowerCase() === "robots");
    assert.ok(robots.length === 1 && attr(robots[0], "content") === "noindex, nofollow", "Customer SPA must preserve pre-release indexing refusal");
  }

  const roots = [...elements(root)].filter(node => attr(node, "id") === "root");
  const mount = roots[0];
  assert.ok(roots.length === 1 && htmlElement(mount, "div") && mount.parentNode === body &&
    mount.attrs.length === 1 && mount.childNodes.length === 0, "SPA must contain one empty native mount");

  let fallbacks = 0;
  let entries = 0;
  for (const node of body.childNodes) {
    if (node === mount || node.nodeName === "#comment" ||
      (node.nodeName === "#text" && /^[\t\n\f\r ]*$/.test(node.value))) continue;
    if (htmlElement(node, "noscript")) {
      assert.ok(++fallbacks === 1 && node.attrs.length === 0 &&
        node.childNodes.length === 1 && node.childNodes[0].nodeName === "#text" &&
        node.childNodes[0].value.trim() === "يجب تفعيل JavaScript لتشغيل التطبيق.",
      "SPA must admit only the native no-JavaScript message");
      continue;
    }
    assert.ok(htmlElement(node, "script") && node.attrs.length === 2 &&
      attr(node, "defer") === "" && attr(node, "src") && isExecutableScriptEntry(node) &&
      node.childNodes.length === 0, "SPA body contains non-native or populated markup");
    entries++;
  }
  assert.ok(entries > 0, "SPA must contain an external native entry script");
}

// Isolated presentation fixture for the emitted static bundle, not a deployed
// host and not an authorization decision. Expo's pinned send handles files.
export function spaApplication(client, name) {
  assert.ok(hosts.some(host => host.name === name), "Unknown native SPA surface");
  assert.ok(statSync(client).isDirectory(), "Missing native SPA export");
  assert.ok(!existsSync(path.join(client, "server")) && !existsSync(path.join(client, "client")) &&
    readdirSync(path.join(client, "_expo")).every(name => name === "static") &&
    statSync(path.join(client, "_expo", "static")).isDirectory(), "SPA export must have no server artifacts");
  const htmlDocuments = readdirSync(client, { recursive: true })
    .map(name => name.replaceAll("\\", "/")).filter(name => /\.html$/i.test(name));
  assert.ok(htmlDocuments.length === 1 && htmlDocuments[0] === "index.html", "SPA must emit exactly one HTML document");
  const index = readFileSync(path.join(client, "index.html"), "utf8");
  assertSpaDocument(index, name);
  const send = expoCliRequire(path.join(root, "apps", name))("send");
  const middleware = (req, res) => {
    let pathname, decoded;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      decoded = decodeURIComponent(pathname);
      // Reject the complete ASCII control range, DEL and backslash after
      // URI decoding, without depending on regex control-character escapes.
      for (const character of decoded) {
        const code = character.codePointAt(0);
        if (code <= 0x1f || code === 0x7f || code === 0x5c) throw new Error("Malformed path");
      }
    } catch { res.writeHead(400); res.end(); return; }
    if (/^\/api(?:\/|$)/.test(decoded) || /^\/_expo\/server(?:\/|$)/.test(decoded)) {
      res.writeHead(404); res.end(); return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }); res.end(); return;
    }
    const asset = /^\/(?:_expo|assets)(?:\/|$)/.test(decoded) ||
      ["/favicon.ico", "/metadata.json"].includes(decoded);
    send(req, asset ? pathname : "/index.html", { root: client, index: false, dotfiles: "deny" })
      .on("error", error => { res.writeHead(error.statusCode ?? 500); res.end(); }).pipe(res);
  };
  return { client, middleware };
}

export async function withLoopback({ client, middleware }, verify) {
  const server = createServer(middleware);
  server.requestTimeout = timeout;
  let started = false;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    started = true;
    const address = server.address();
    assert.ok(address && typeof address !== "string" && address.address === "127.0.0.1");
    // A receipt cannot escape until the owned server has closed successfully.
    return await verify("http://127.0.0.1:" + address.port, client);
  } finally {
    if (started || server.listening) {
      const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    }
  }
}

// This verifies an isolated native export artifact, not a serving deployment,
// browser navigation, authenticated owner access or Captain release admission.
export async function verifySpaExport(name, directory) {
  const host = hosts.find(item => item.name === name);
  assert.ok(host, "Unknown native SPA surface");
  const documents = ["/", ...host.documentRoutes, ...host.retiredRoutes, ...retiredRoutes];
  const absent = ["/api/not-a-route", ...host.absentApiRoutes, "/_expo/server/render.js", "/_expo/static/missing-client-chunk.js"];
  const methods = ["POST", "PUT", "PATCH", "DELETE"];
  return withLoopback(spaApplication(directory, name), async (origin, client) => {
    const request = (route, method = "GET") =>
      requestSsr(origin + route, { method, signal: AbortSignal.timeout(timeout) });
    const index = readFileSync(path.join(client, "index.html"));
    const assets = documentAssets(index.toString("utf8"), origin);
    let routes = 0;
    for (const route of documents) {
      const response = await request(route);
      assert.equal(response.status, 200, route + ": SPA document fallback");
      assert.equal(mimeEssence(response), "text/html");
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(index), route + ": exact empty public shell");
      routes++;
      const head = await request(route, "HEAD");
      assert.equal(head.status, 200, route + ": HEAD status");
      assert.equal(mimeEssence(head), "text/html");
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      routes++;
      for (const method of methods) {
        const denied = await request(route, method);
        assert.equal(denied.status, 405, method + " " + route + ": static fixture must reject mutations");
        assert.equal(denied.headers.get("allow"), "GET, HEAD");
        assert.equal(denied.headers.get("location"), null);
        await denied.arrayBuffer();
        routes++;
      }
    }
    for (const asset of assets) await assertAssetResponse(await request(asset.url),
      readFileSync(path.join(client, ...asset.file.split("/"))), asset);
    for (const route of absent) {
      const checks = route.startsWith("/api/") || route.startsWith("/_expo/server/") ? ["GET", "HEAD", ...methods] : ["GET", "HEAD"];
      for (const method of checks) {
        const response = await request(route, method);
        assert.equal(response.status, 404, method + " " + route + ": absent API or asset");
        assert.equal(response.headers.get("location"), null);
        await response.arrayBuffer();
        routes++;
      }
    }
    const malformed = await request("/_expo/static/%00.js");
    assert.equal(malformed.status, 400);
    await malformed.arrayBuffer();
    return { routes: routes + 1, assets: assets.length };
  });
}

async function verifySpaHost(host) {
  const app = path.join(root, "apps", host.name);
  assertNoSsrEnvironmentFiles(app);
  const receipt = await verifySpaExport(host.name, path.join(app, "dist"));
  console.log("EXPO_WEB_PRODUCTION_SPA_HTTP_PASS app=" + host.name + " requests=" + receipt.routes +
    " exactClientAssets=" + receipt.assets + " server=absent rtl=true loopback=true browser_navigation=NOT_RUN" +
    (host.developmentOnly ? " release_admission=NOT_GRANTED" : ""));
}

async function main(args) {
  const host = hosts.find(item => item.name === args[1]);
  if (args[0] === "--host") {
    assert.ok(args.length === 2 && host, "Unknown isolated Expo host");
    assertIsolatedSsrEnvironment(process.env);
    await verifySpaHost(host);
    return;
  }

  assert.ok(args.length === 0 || (args.length === 2 && args[0] === "--app" && host),
    "Usage: verify-expo-web-http.mjs [--app customer|merchant|captain]");
  const selected = args.length === 0 ? hosts.filter(item => !item.developmentOnly) : [host];
  const failed = [];
  for (const app of selected) {
    const result = spawnSync(process.execPath, [process.argv[1], "--host", app.name], {
      cwd: root, env: isolatedSsrEnvironment(), stdio: "inherit", windowsHide: true, timeout: 120000,
    });
    if (result.error || result.status !== 0) {
      failed.push(app.name);
      if (result.error) console.error("Expo export child verification failed: " + app.name, result.error.message);
    }
  }
  assert.equal(failed.length, 0, "Expo export host failed: " + failed.join(", "));
  console.log("EXPO_WEB_SMOKE_PASS hosts=" + selected.length +
    " apps=" + selected.map(app => app.name).join(",") +
    " captain_release_admission=NOT_GRANTED browser_navigation=NOT_RUN");
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  await main(process.argv.slice(2));

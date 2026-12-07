#!/usr/bin/env node
// Production-export acceptance for native Expo single-page output.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { javascriptMimes } from "../dev/web-document.mjs";
import { mimeEssence, requestWebHttp } from "../dev/web-http.mjs";
import { assertIsolatedWebEnvironment, assertNoWebEnvironmentFiles, isolatedWebEnvironment } from "../dev/web-smoke-environment.mjs";
import { assertExpoSpaDocument, documentAssets, expoCliRequire } from "./expo-spa-document.mjs";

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

export async function assertAssetResponse(response, expected, asset) {
  assert.equal(response.status, 200, asset.url + ": asset HTTP status");
  const mime = mimeEssence(response);
  assert.ok(asset.type === "script" ? javascriptMimes.includes(mime) : mime === "text/css", asset.url + ": asset MIME type");
  assert.ok(expected.length > 0, asset.url + ": empty exported asset");
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), asset.url + ": served bytes differ from export");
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
  assertExpoSpaDocument(index, { name, stage: "export" });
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
      requestWebHttp(origin + route, { method, signal: AbortSignal.timeout(timeout) });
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
  assertNoWebEnvironmentFiles(app);
  const receipt = await verifySpaExport(host.name, path.join(app, "dist"));
  console.log("EXPO_WEB_PRODUCTION_SPA_HTTP_PASS app=" + host.name + " requests=" + receipt.routes +
    " exactClientAssets=" + receipt.assets + " server=absent rtl=true loopback=true browser_navigation=NOT_RUN" +
    (host.developmentOnly ? " release_admission=NOT_GRANTED" : ""));
}

async function main(args) {
  const host = hosts.find(item => item.name === args[1]);
  if (args[0] === "--host") {
    assert.ok(args.length === 2 && host, "Unknown isolated Expo host");
    assertIsolatedWebEnvironment(process.env);
    await verifySpaHost(host);
    return;
  }

  assert.ok(args.length === 0 || (args.length === 2 && args[0] === "--app" && host),
    "Usage: verify-expo-web-http.mjs [--app customer|merchant|captain]");
  const selected = args.length === 0 ? hosts.filter(item => !item.developmentOnly) : [host];
  const failed = [];
  for (const app of selected) {
    const result = spawnSync(process.execPath, [process.argv[1], "--host", app.name], {
      cwd: root, env: isolatedWebEnvironment(), stdio: "inherit", windowsHide: true, timeout: 120000,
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

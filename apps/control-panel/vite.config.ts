import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { canonicalOperatorEntryRedirect, resolveIsolatedOperatorConfig } from "./src/server/operator-passkey-config.ts";

const configDir = dirname(fileURLToPath(import.meta.url));
const cspNoncePlaceholder = "__BTHWANI_CSP_NONCE__";

const developmentBrowserOrigins = [
  "http://identity.bthwani.localhost:3211",
  "http://dsh.bthwani.localhost:3212",
  "http://wlt.bthwani.localhost:3213",
] as const;

const isolatedEnvKeys = [
  "BTHWANI_ISOLATED_TEST_MODE",
  "OPERATOR_ENABLE_ISOLATED_PASSKEY",
  "OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP",
  "OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY",
] as const;

export function loadIsolatedOperatorEnv(
  mode: string,
  envDir = configDir,
  processEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const loaded = loadEnv(mode, envDir, "");
  const filtered: Record<string, string | undefined> = {
    NODE_ENV: processEnv.NODE_ENV ?? (mode === "development" ? "development" : "production"),
  };
  for (const key of isolatedEnvKeys) {
    filtered[key] = processEnv[key] ?? loaded[key];
  }
  return filtered;
}

export function buildOperatorCsp(development: boolean, nonce?: string): string {
  const connections = development ? ["'self'", "ws:", ...developmentBrowserOrigins].join(" ") : "'self'";
  const scriptSrc = development
    ? nonce
      ? `script-src 'self' 'nonce-${nonce}'`
      : "script-src 'self'"
    : "script-src 'self'";
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connections}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    ...(development ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
}

export function operatorSecurityHeaders(development: boolean, nonce?: string): Record<string, string> {
  return {
    "Content-Security-Policy": buildOperatorCsp(development, nonce),
    "Cache-Control": "private, no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  };
}

const admittedExactRoutes = new Set([
  "/",
  "/workspace",
  "/access",
  "/captains",
  "/captains/registrations",
  "/catalog",
  "/catalog/categories",
  "/catalog/products",
  "/catalog/shared-products",
  "/finance",
  "/finance/merchant-store-commissions",
  "/finance/merchant-commission-receivables",
  "/finance/partner-store-commissions",
  "/finance/partner-commission-receivables",
  "/hr",
  "/hr/employees",
  "/marketing",
  "/merchants",
  "/merchants/joining",
  "/merchants/public-stores",
  "/operations",
  "/operations/stage-targets",
  "/operations/store-availability",
  "/policies",
  "/policies/stage-targets",
  "/policies/store-registration",
]);

const admittedParamRoutes = [
  /^\/access\/operators\/[^/]+$/,
  /^\/captains\/[^/]+$/,
  /^\/hr\/employees\/[^/]+$/,
  /^\/merchants\/public-stores\/[^/]+$/,
  /^\/merchants\/stores\/[^/]+$/,
  /^\/operations\/[^/]+$/,
];

const devInternalPrefixes = ["/@vite/", "/@react-refresh", "/@fs/", "/@id/", "/node_modules/", "/src/", "/app/", "/assets/", "/__vite_ping"];
const previewAssetPrefixes = ["/assets/"];

export function isAdmittedOperatorPath(pathname: string, development: boolean): boolean {
  if (pathname === "/api" || pathname.startsWith("/api/")) return false;
  if (admittedExactRoutes.has(pathname)) return true;
  if (admittedParamRoutes.some((pattern) => pattern.test(pathname))) return true;
  const prefixes = development ? devInternalPrefixes : previewAssetPrefixes;
  if (prefixes.some((prefix) => pathname === prefix || pathname.startsWith(prefix))) return true;
  if (pathname === "/favicon.ico" || pathname === "/index.html") return true;
  if (development && /\/[^/]+\.[a-zA-Z0-9]+$/.test(pathname)) return true;
  return false;
}

function requestPathname(rawUrl: string | undefined): string {
  const pathOnly = (rawUrl ?? "/").split("?", 1)[0] || "/";
  return pathOnly.length > 1 && pathOnly.endsWith("/") ? pathOnly.slice(0, -1) : pathOnly;
}

function sendNotFound(res: import("node:http").ServerResponse, headers: Record<string, string>) {
  res.statusCode = 404;
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end("Not Found");
}

function operatorHostPolicyPlugin(development: boolean): Plugin {
  const enforceHeaders = (res: import("node:http").ServerResponse, headers: Record<string, string>) => {
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    const originalWriteHead = res.writeHead.bind(res);
    res.writeHead = ((statusCode: number, statusMessage?: unknown, headerArg?: unknown) => {
      if (!res.headersSent) {
        for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
      }
      if (typeof statusMessage === "string") {
        return originalWriteHead(statusCode, statusMessage, headerArg as never);
      }
      return originalWriteHead(statusCode, statusMessage as never);
    }) as typeof res.writeHead;
  };
  return {
    name: "bthwani-operator-host-policy",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const redirect = canonicalOperatorEntryRedirect(req.headers.host ?? null);
        if (redirect) {
          res.statusCode = 307;
          res.setHeader("Location", redirect);
          res.setHeader("Cache-Control", "private, no-store");
          res.end();
          return;
        }
        const pathname = requestPathname(req.url);
        const method = (req.method ?? "GET").toUpperCase();
        const nonce = development ? randomBytes(16).toString("base64") : undefined;
        const headers = operatorSecurityHeaders(development, nonce);
        if (pathname === "/api" || pathname.startsWith("/api/") || ((method === "GET" || method === "HEAD") && !isAdmittedOperatorPath(pathname, true))) {
          sendNotFound(res, headers);
          return;
        }
        if (method !== "GET" && method !== "HEAD" && !devInternalPrefixes.some((p) => pathname.startsWith(p))) {
          sendNotFound(res, headers);
          return;
        }
        enforceHeaders(res, headers);
        if (nonce) {
          const originalEnd = res.end.bind(res);
          res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
            if (!res.headersSent) {
              for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
            }
            const contentType = String(res.getHeader("content-type") ?? "");
            if (contentType.includes("text/html") && chunk !== undefined && chunk !== null) {
              if (!/charset\s*=/i.test(contentType)) {
                res.setHeader("Content-Type", "text/html; charset=utf-8");
              }
              const html = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
              const rewritten = html.replaceAll(cspNoncePlaceholder, nonce);
              res.removeHeader("content-length");
              return originalEnd(rewritten, "utf8", typeof encoding === "function" ? encoding : cb);
            }
            return originalEnd(chunk as never, encoding as never, cb as never);
          }) as typeof res.end;
        }
        next();
      });
    },
    configurePreviewServer(server) {
      const headers = operatorSecurityHeaders(false);
      server.middlewares.use((req, res, next) => {
        const redirect = canonicalOperatorEntryRedirect(req.headers.host ?? null);
        if (redirect) {
          res.statusCode = 307;
          res.setHeader("Location", redirect);
          res.setHeader("Cache-Control", "private, no-store");
          res.end();
          return;
        }
        const pathname = requestPathname(req.url);
        const method = (req.method ?? "GET").toUpperCase();
        if (pathname === "/api" || pathname.startsWith("/api/") || (method !== "GET" && method !== "HEAD") || !isAdmittedOperatorPath(pathname, false)) {
          sendNotFound(res, headers);
          return;
        }
        enforceHeaders(res, headers);
        next();
      });
    },
  };
}

export default defineConfig(({ command, mode, isPreview }) => {
  const development = command === "serve" && !isPreview && mode === "development";
  const isolatedConfig = development ? resolveIsolatedOperatorConfig(loadIsolatedOperatorEnv(mode, configDir)) : null;
  return {
    ...(development ? { html: { cspNonce: cspNoncePlaceholder } } : {}),
    plugins: [react(), operatorHostPolicyPlugin(development)],
    define: {
      __BTHWANI_OPERATOR_ISOLATED_CONFIG__: JSON.stringify(isolatedConfig),
    },
    server: {
      host: "127.0.0.1",
      port: 13000,
      strictPort: true,
    },
    preview: {
      host: "127.0.0.1",
      port: 13000,
      strictPort: true,
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
    },
  };
});

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { canonicalOperatorEntryRedirect, resolveIsolatedOperatorConfig } from "./src/server/operator-passkey-config.ts";

const developmentBrowserOrigins = [
  "http://identity.bthwani.localhost:3211",
  "http://dsh.bthwani.localhost:3212",
  "http://wlt.bthwani.localhost:3213",
] as const;

export function buildOperatorCsp(development: boolean): string {
  const connections = development ? ["'self'", "ws:", ...developmentBrowserOrigins].join(" ") : "'self'";
  return [
    "default-src 'self'",
    development ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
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

export function operatorSecurityHeaders(development: boolean): Record<string, string> {
  return {
    "Content-Security-Policy": buildOperatorCsp(development),
    "Cache-Control": "private, no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  };
}

function operatorHostPolicyPlugin(development: boolean): Plugin {
  const headers = operatorSecurityHeaders(development);
  const attach = (server: { middlewares: { use: (handler: (req: { headers: { host?: string } }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: () => void }, next: () => void) => void) => void } }) => {
    server.middlewares.use((req, res, next) => {
      const redirect = canonicalOperatorEntryRedirect(req.headers.host ?? null);
      if (redirect) {
        res.statusCode = 307;
        res.setHeader("Location", redirect);
        res.setHeader("Cache-Control", "private, no-store");
        res.end();
        return;
      }
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
      next();
    });
  };
  return {
    name: "bthwani-operator-host-policy",
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

export default defineConfig(({ command }) => {
  const development = command === "serve";
  const isolatedConfig = development
    ? resolveIsolatedOperatorConfig({ ...process.env, NODE_ENV: process.env.NODE_ENV ?? "development" })
    : null;
  return {
    plugins: [react(), operatorHostPolicyPlugin(development)],
    define: {
      __BTHWANI_OPERATOR_ISOLATED_CONFIG__: JSON.stringify(isolatedConfig),
    },
    server: {
      host: "127.0.0.1",
      port: 13000,
      strictPort: true,
      headers: operatorSecurityHeaders(true),
    },
    preview: {
      host: "127.0.0.1",
      port: 13000,
      strictPort: true,
      headers: operatorSecurityHeaders(false),
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
    },
  };
});

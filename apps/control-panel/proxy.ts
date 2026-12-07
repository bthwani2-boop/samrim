import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { wltDevelopmentBrowserOrigin } from "@bthwani/wlt";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server.js";

// The Operator host is request-rendered: its CSP nonce must never be reused in cached HTML.
// Authorization is enforced by Identity/owner APIs, not by this presentation-layer Proxy.
export async function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const development = process.env.NODE_ENV === "development";
  // Only the canonical isolated development owner destinations are admitted.
  // Production remains fail-closed until its own direct-owner topology is admitted.
  const connections = development
    ? ["'self'", "ws:", identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, wltDevelopmentBrowserOrigin].join(" ")
    : "'self'";

  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    // Ant Design's SSR registry and current Stage-4 JSX style attributes still need inline CSS.
    // Do not relax script-src for this compatibility boundary.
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

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  // Overwrite untrusted client headers with the actual matched route.
  requestHeaders.set("x-bthwani-route", request.nextUrl.pathname);
  requestHeaders.set("Content-Security-Policy", policy);
  // Identity owns browser credential rotation at its direct session endpoint.
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};

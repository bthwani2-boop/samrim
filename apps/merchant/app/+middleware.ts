import type { MiddlewareFunction } from "expo-router/server";

// Private owner data is never server-rendered by this application. The
// owner-verified client gate admits the current route after hydration.
export const unstable_settings = {
  matcher: { patterns: [/^\/(?:home|orders|products|wallet|more|store|account|employees|insights)(?:\/|$)/] },
};
const middleware: MiddlewareFunction = request => {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 403 });
};
export default middleware;

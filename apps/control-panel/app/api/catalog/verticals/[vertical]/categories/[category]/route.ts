import { changeOperatorCatalogCategory, DshPublicError, isPublicId, prepareCatalogCategoryChange } from "@bthwani/dsh";
import { readBoundedJSON } from "@bthwani/http-json";
import { isIdentityCredential } from "@bthwani/identity";
import { cookies } from "next/headers";
import { type NextRequest, NextResponse } from "next/server";
import { currentOperatorAccessState } from "../../../../../../../src/server/current-operator-access";
import { isolatedOperatorOrigin, isTrustedOperatorLoopbackTarget, OPERATOR_COOKIE, resolveIsolatedOperatorConfig } from "../../../../../../../src/server/operator-passkey-config";
import { privateResponseHeaders, unavailableSessionResponse } from "../../../../../../../src/server/request-security";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const reply = (code: string, status: number) => NextResponse.json({ code }, { status, headers: privateResponseHeaders });

export async function PUT(request: NextRequest, context: Readonly<{ params: Promise<{ vertical: string; category: string }> }>) {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return unavailableSessionResponse();
  const { vertical, category } = await context.params;
  if (!isPublicId(vertical) || !isPublicId(category) ||
      request.headers.get("origin") !== config.browserOrigin ||
      request.headers.get("sec-fetch-site") === "cross-site" ||
      !isTrustedOperatorLoopbackTarget(request, config.browserOrigin)) return reply("INVALID_REQUEST", 400);
  const state = await currentOperatorAccessState();
  if (state.status !== "verified") return state.status === "signed-out" ? reply("UNAUTHORIZED", 401) : unavailableSessionResponse();
  const { access } = state;
  if (!access.grants.includes("catalog") || request.headers.get("X-BThwani-Operator") !== encodeURIComponent(access.actorId)) {
    return reply("FORBIDDEN", 403);
  }
  const origin = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  const bearer = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!origin) return reply("DSH_OWNER_UNAVAILABLE", 503);
  if (!isIdentityCredential(bearer)) return reply("UNAUTHORIZED", 401);
  const input = await readBoundedJSON(request, { direction: "request", signal: request.signal, maxBytes: 4096, timeoutMs: 2000 });
  const change = prepareCatalogCategoryChange(category, input);
  if (!change) return reply("INVALID_REQUEST", 400);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    const result = await changeOperatorCatalogCategory(origin, access.actorId, vertical, category, bearer, change, signal);
    return NextResponse.json(result, { headers: privateResponseHeaders });
  } catch (error) {
    if (error instanceof DshPublicError) {
      if (error.status === 400) return reply("INVALID_REQUEST", 400);
      if (error.status === 401) return reply("UNAUTHORIZED", 401);
      if (error.status === 403) return reply("FORBIDDEN", 403);
      if (error.status === 404) return reply("VERTICAL_NOT_FOUND", 404);
      if (error.status === 409) return reply("CATEGORY_CONFLICT", 409);
    }
    return reply("OPERATION_RESULT_UNKNOWN", 503);
  }
}

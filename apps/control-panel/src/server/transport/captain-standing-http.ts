import { privateResponseHeaders as privateHeaders } from "../request-security";
import "server-only";
import {type CaptainStandingStatus,
  captainStandingStatuses, changeOperatorCaptainStanding, DshPublicError, getOperatorCaptainStanding, isCaptainStandingActorId, isOperatorCaptainCursor,
  listOperatorCaptainStandings,
} from "@bthwani/dsh";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { readOperatorAccessState } from "../operator-passkey-access";
import { isolatedOperatorOrigin, isTrustedOperatorLoopbackTarget, OPERATOR_COOKIE, resolveIsolatedOperatorConfig } from "../operator-passkey-config";
import { boundedRequestBody } from "../operator-passkey-transport";

const error = (code: string, status: number) => NextResponse.json({ code }, { status, headers: privateHeaders });

/** The HttpOnly bearer authenticates the operator. The detail page's binding
 * prevents a read or draft from carrying over to a different operator. */
export async function handleCaptainStandingRequest(request: Request, actorId?: string) {
  const config = resolveIsolatedOperatorConfig(process.env);
  const owner = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  if (!config || !owner) return error("OWNER_UNAVAILABLE", 503);
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const allowed = actorId === undefined ? ["status", "limit", "cursor"] : [];
  const changing = request.method === "PATCH" && actorId !== undefined;
  if (request.method !== "GET" && !changing) return error("METHOD_NOT_ALLOWED", 405);
  if (changing && (origin !== config.browserOrigin ||
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")) {
    return error("FORBIDDEN", 403);
  }
  // Require the canonical browser origin before validating Captain query parameters.
  if (!isTrustedOperatorLoopbackTarget(request, config.browserOrigin, true) ||
    (origin !== null && origin !== config.browserOrigin) ||
    (site !== null && site !== "same-origin" && site !== "none")) {
    return error("FORBIDDEN", 403);
  }
  const params = url.searchParams;
  if (url.search.length > 2048 || [...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length !== 1) ||
    (actorId !== undefined && !isCaptainStandingActorId(actorId))) return error("INVALID_REQUEST", 400);
  try { decodeURIComponent(url.search); } catch { return error("INVALID_REQUEST", 400); }
  const status = params.get("status") ?? "PENDING";
  const limit = params.get("limit");
  const cursor = params.get("cursor");
  if (!captainStandingStatuses.includes(status as CaptainStandingStatus) ||
    (limit !== null && !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) ||
    (cursor !== null && !isOperatorCaptainCursor(cursor, status as CaptainStandingStatus))) return error("INVALID_REQUEST", 400);
  const bearer = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!bearer || !/^[A-Za-z0-9_-]{43}$/.test(bearer)) return error("UNAUTHORIZED", 401);
  const state = await readOperatorAccessState(config, bearer);
  if (state.status !== "verified") return state.status === "signed-out"
    ? error("UNAUTHORIZED", 401) : error("OWNER_UNAVAILABLE", 503);
  const { access } = state;
  const operatorBinding = encodeURIComponent(access.actorId);
  const expectedBinding = request.headers.get("X-BThwani-Operator");
  if (!access.grants.includes("operations") ||
    ((actorId !== undefined || cursor !== null || expectedBinding !== null) && expectedBinding !== operatorBinding)) {
    return error("FORBIDDEN", 403);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
  try {
    let result: unknown;
    if (changing && actorId !== undefined) {
      const raw = await boundedRequestBody(request, 2048);
      if (raw === null || signal.aborted) return error("INVALID_REQUEST", 400);
      let change: unknown;
      try { change = JSON.parse(raw) as unknown; }
      catch { return error("INVALID_REQUEST", 400); }
      if (!change || typeof change !== "object" || Array.isArray(change)) return error("INVALID_REQUEST", 400);
      const item = change as Record<string, unknown>;
      if (Object.keys(item).length !== 4 ||
        !["status", "expectedVersion", "operationId", "reason"].every(key => Object.hasOwn(item, key))) {
        return error("INVALID_REQUEST", 400);
      }
      result = await changeOperatorCaptainStanding(owner, actorId, bearer, {
        status: item.status as "APPROVED" | "SUSPENDED" | "REVOKED",
        expectedVersion: item.expectedVersion as number,
        operationId: item.operationId as string,
        reason: item.reason as string,
      }, signal);
    } else {
      result = actorId === undefined
        ? await listOperatorCaptainStandings(owner, bearer, {
          status: status as CaptainStandingStatus, ...(limit === null ? {} : { limit: Number(limit) }),
          ...(cursor === null ? {} : { cursor }), signal,
        })
        : await getOperatorCaptainStanding(owner, actorId, bearer, signal);
    }
    return NextResponse.json(result, { status: 200, headers: {
      ...privateHeaders, "X-BThwani-Operator": operatorBinding,
    } });
  } catch (reason) {
    if (reason instanceof DshPublicError) {
      const status = reason.status;
      if (status === 400) return error("INVALID_REQUEST", 400);
      if (status === 401) return error("UNAUTHORIZED", 401);
      if (status === 403) return error("FORBIDDEN", 403);
      if (status === 404 && actorId !== undefined) return error("NOT_FOUND", 404);
      if (status === 409 && changing) return error("CONFLICT", 409);
      if (changing && reason.code === "OPERATION_RESULT_UNKNOWN") return error("OPERATION_RESULT_UNKNOWN", 503);
    }
    return error("OWNER_UNAVAILABLE", 503);
  }
}

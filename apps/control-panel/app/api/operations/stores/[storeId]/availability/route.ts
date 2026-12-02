import { DshPublicError, isPublicId, prepareStoreOperationalChange, updateStoreOperationalAvailability } from "@bthwani/dsh";
import { admitsJSONMediaType, readBoundedJSON } from "@bthwani/http-json";
import { currentOperatorCredential } from "../../../../../../src/server/current-operator-access";
import { readOperatorAccessState } from "../../../../../../src/server/operator-passkey-access";
import { isolatedOperatorOrigin, isTrustedOperatorRequest, resolveIsolatedOperatorConfig } from "../../../../../../src/server/operator-passkey-config";
import { privateResponseHeaders as privateHeaders } from "../../../../../../src/server/request-security";

export const runtime = "nodejs";

function failure(status: number, code: string): Response {
  return Response.json({ code }, { status, headers: privateHeaders });
}

export async function PATCH(request: Request, { params }: { params: Promise<{ storeId: string }> }) {
  const config = resolveIsolatedOperatorConfig(process.env);
  const owner = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  if (!config || !owner) return failure(503, "OWNER_UNAVAILABLE");
  if (!isTrustedOperatorRequest(request, config, "PATCH")) return failure(403, "FORBIDDEN");

  const { storeId } = await params;
  if (!isPublicId(storeId) || !admitsJSONMediaType(request.headers)) return failure(400, "INVALID_REQUEST");

  // Verify and dispatch with the same HttpOnly credential. The browser's
  // actor binding narrows the operation; it never supplies authority.
  const bearer = await currentOperatorCredential();
  if (!bearer) return failure(401, "UNAUTHENTICATED");
  const state = await readOperatorAccessState(config, bearer);
  if (state.status !== "verified") {
    return state.status === "signed-out" ? failure(401, "UNAUTHENTICATED") : failure(503, "OWNER_UNAVAILABLE");
  }
  const { actorId, grants } = state.access;
  if (!grants.includes("operations") || request.headers.get("X-BThwani-Operator") !== encodeURIComponent(actorId)) {
    return failure(403, "FORBIDDEN");
  }

  const input = await readBoundedJSON(request, {
    direction: "request", signal: request.signal, maxBytes: 16 * 1024, timeoutMs: 2000,
  });
  if (input === null) return failure(400, "INVALID_REQUEST");

  try {
    // DSH alone owns command semantics, including the optional pause.
    const command = prepareStoreOperationalChange(input);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    await updateStoreOperationalAvailability(owner, storeId, bearer, command, signal, actorId);
    return new Response(null, { status: 204, headers: privateHeaders });
  } catch (error) {
    if (error instanceof DshPublicError && [400, 401, 403, 404, 409].includes(error.status)) {
      return failure(error.status, error.code);
    }
    return failure(503, "OPERATION_RESULT_UNKNOWN");
  }
}

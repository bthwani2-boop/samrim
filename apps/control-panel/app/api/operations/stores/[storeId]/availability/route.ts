import { parseJSONDocument } from "@bthwani/http-json";
import { DshPublicError, type StoreOperationalChange, updateStoreOperationalAvailability } from "@bthwani/dsh";
import { cookies } from "next/headers";
import { currentOperatorAccessState } from "../../../../../../src/server/current-operator-access";
import { isolatedOperatorOrigin, isTrustedOperatorRequest, OPERATOR_COOKIE, resolveIsolatedOperatorConfig } from "../../../../../../src/server/operator-passkey-config";
import { boundedRequestBody } from "../../../../../../src/server/operator-passkey-transport";
import { privateResponseHeaders as privateHeaders } from "../../../../../../src/server/request-security";

export const runtime = "nodejs";


const failure = (status: number, code: string) => Response.json({ code }, { status, headers: privateHeaders });

function parseCommand(raw: string | null): StoreOperationalChange | null {
  if (!raw || Buffer.byteLength(raw, "utf8") > 16 * 1024) return null;
  try {
    const body: unknown = parseJSONDocument(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const keys = ["operationId", "expectedVersion", "weekly", "preparationMinutes", "pausedUntil", "reason"];
    if (Object.keys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key))) return null;
    const command = body as StoreOperationalChange;
    return command.pausedUntil === null || typeof command.pausedUntil === "string" ? command : null;
  } catch {
    return null;
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ storeId: string }> }) {
  const options = resolveIsolatedOperatorConfig(process.env);
  const owner = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  if (!options || !owner) return failure(503, "OWNER_UNAVAILABLE");
  if (!isTrustedOperatorRequest(request, options, "PATCH")) return failure(403, "FORBIDDEN");
  const { storeId } = await params;
  if (!/^[a-z0-9-]{1,64}$/.test(storeId) ||
      request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return failure(400, "INVALID_REQUEST");
  }
  const bearer = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!bearer) return failure(401, "UNAUTHENTICATED");
  const state = await currentOperatorAccessState();
  if (state.status !== "verified") {
    return state.status === "signed-out" ? failure(401, "UNAUTHENTICATED") : failure(503, "OWNER_UNAVAILABLE");
  }
  const { access } = state;
  if (!access.grants.includes("operations") ||
      request.headers.get("X-BThwani-Operator") !== encodeURIComponent(access.actorId)) {
    return failure(403, "FORBIDDEN");
  }
  const command = parseCommand(await boundedRequestBody(request));
  if (!command) return failure(400, "INVALID_REQUEST");
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    await updateStoreOperationalAvailability(owner, storeId, bearer, command, signal, access.actorId);
    return new Response(null, { status: 204, headers: privateHeaders });
  } catch (error) {
    if (error instanceof DshPublicError && [400, 401, 403, 404, 409].includes(error.status)) {
      return failure(error.status, error.code);
    }
    return failure(503, "OPERATION_RESULT_UNKNOWN");
  }
}

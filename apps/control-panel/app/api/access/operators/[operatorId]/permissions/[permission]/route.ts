import { changeOriginalOperatorPermission, IdentityClientError, isOperatorActorId } from "@bthwani/identity";
import { cookies } from "next/headers";
import { isOperatorPermission } from "../../../../../../../src/features/session/operator-permissions";
import { currentOriginalOperatorPermissionState } from "../../../../../../../src/server/current-operator-access";
import { isTrustedOperatorRequest, OPERATOR_COOKIE, resolveIsolatedOperatorConfig } from "../../../../../../../src/server/operator-passkey-config";
import { boundedOperatorPermissionCommand } from "../../../../../../../src/server/operator-passkey-transport";
import { privateResponseHeaders as privateHeaders } from "../../../../../../../src/server/request-security";

export const runtime = "nodejs";
const failure = (status: number, code: string) => Response.json({ code }, { status, headers: privateHeaders });

export async function PATCH(request: Request, { params }: {
  params: Promise<{ operatorId: string; permission: string }>;
}) {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return failure(503, "OWNER_UNAVAILABLE");
  if (!isTrustedOperatorRequest(request, config, "PATCH")) return failure(403, "FORBIDDEN");

  const { operatorId, permission } = await params;
  if (!isOperatorActorId(operatorId) || !isOperatorPermission(permission) ||
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "application/x-www-form-urlencoded") {
    return failure(400, "INVALID_REQUEST");
  }

  const bearer = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!bearer) return failure(401, "UNAUTHORIZED");
  const original = await currentOriginalOperatorPermissionState();
  if (original.status !== "verified") {
    if (original.status === "signed-out") return failure(401, "UNAUTHORIZED");
    return original.status === "denied" ? failure(403, "FORBIDDEN") : failure(503, "OWNER_UNAVAILABLE");
  }
  if (original.actorId === operatorId ||
      request.headers.get("x-bthwani-operator") !== encodeURIComponent(original.actorId)) {
    return failure(403, "FORBIDDEN");
  }

  const command = await boundedOperatorPermissionCommand(request);
  if (!command) return failure(400, "INVALID_REQUEST");
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    const result = await changeOriginalOperatorPermission(config.identityOrigin, bearer, operatorId, permission, command, signal);
    return Response.json(result, { headers: privateHeaders });
  } catch (error) {
    if (error instanceof IdentityClientError && [400, 401, 403, 404, 409].includes(error.status)) {
      return failure(error.status, error.code);
    }
    return failure(503, "OPERATION_RESULT_UNKNOWN");
  }
}

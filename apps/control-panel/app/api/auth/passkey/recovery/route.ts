import { parseJSONDocument } from "@bthwani/http-json";
import { identityOperations } from "@bthwani/identity";
import { NextResponse } from "next/server";
import { isTrustedOperatorRequest, resolveOperatorRecoveryConfig } from "../../../../../src/server/operator-passkey-config";
import { boundedRequestBody, boundedResponseJSON, operatorIdentityRequest } from "../../../../../src/server/operator-passkey-transport";
import { validInitialOperatorPayload } from "../../../../../src/server/operator-passkey-validation";
import { passkeyFailureResponse, privateResponseHeaders, unavailableSessionResponse } from "../../../../../src/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const config = resolveOperatorRecoveryConfig(process.env);
  if (!config) return unavailableSessionResponse();
  if (!isTrustedOperatorRequest(request, config) ||
      request.headers.get("content-type")?.toLowerCase() !== "application/json") {
    return passkeyFailureResponse(400);
  }
  const raw = await boundedRequestBody(request);
  if (raw === null) return passkeyFailureResponse(400);
  let body: unknown;
  try {
    body = parseJSONDocument(raw);
  } catch {
    return passkeyFailureResponse(400);
  }
  if (!validInitialOperatorPayload(body, true)) return passkeyFailureResponse(400);

  try {
    const reply = await operatorIdentityRequest(config, identityOperations.finishExistingOperatorPasskeyRecovery, {
      headers: { "Content-Type": "application/json" }, body: raw,
    });
    if (reply.status !== 200) return passkeyFailureResponse(reply.status, true);
    const result = await boundedResponseJSON(reply);
    if (!result || typeof result !== "object" || Array.isArray(result) ||
        Object.keys(result).length !== 1 || (result as { recovered?: unknown }).recovered !== true) {
      return passkeyFailureResponse(503);
    }
    // A completed recovery is not login and cannot issue a browser session.
    return NextResponse.json({ recovered: true }, { status: 200, headers: privateResponseHeaders });
  } catch {
    return passkeyFailureResponse(503);
  }
}

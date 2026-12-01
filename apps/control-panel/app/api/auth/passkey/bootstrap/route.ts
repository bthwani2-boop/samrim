import { parseJSONDocument } from "@bthwani/http-json";
import { identityOperations } from "@bthwani/identity";
import { NextResponse } from "next/server";
import { isTrustedOperatorRequest, resolveInitialOperatorBootstrapConfig } from "../../../../../src/server/operator-passkey-config";
import { boundedRequestBody, boundedResponseJSON, operatorIdentityRequest } from "../../../../../src/server/operator-passkey-transport";
import { validInitialOperatorPayload } from "../../../../../src/server/operator-passkey-validation";
import { passkeyFailureResponse, privateResponseHeaders, unavailableSessionResponse } from "../../../../../src/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const config = resolveInitialOperatorBootstrapConfig(process.env);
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
    const reply = await operatorIdentityRequest(config, identityOperations.finishInitialOperatorPasskeyRegistration, {
      headers: { "Content-Type": "application/json" }, body: raw,
    });
    if (reply.status !== 201) return passkeyFailureResponse(reply.status, true);
    const result = await boundedResponseJSON(reply);
    if (!result || typeof result !== "object" || Array.isArray(result) ||
        Object.keys(result).length !== 1 || (result as { registered?: unknown }).registered !== true) {
      return passkeyFailureResponse(503);
    }
    // A completed enrollment is not login and cannot issue a browser session.
    return NextResponse.json({ registered: true }, { status: 201, headers: privateResponseHeaders });
  } catch {
    return passkeyFailureResponse(503);
  }
}

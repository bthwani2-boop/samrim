import { parseJSONDocument } from "@bthwani/http-json";
import { identityOperations } from "@bthwani/identity";
import { NextResponse } from "next/server";
import { isTrustedOperatorRequest, resolveInitialOperatorBootstrapConfig } from "../../../../../../src/server/operator-passkey-config";
import { boundedRequestBody, boundedResponseJSON, operatorIdentityRequest } from "../../../../../../src/server/operator-passkey-transport";
import { parseInitialOperatorOptions, validInitialOperatorPayload } from "../../../../../../src/server/operator-passkey-validation";
import { passkeyFailureResponse, privateResponseHeaders, unavailableSessionResponse } from "../../../../../../src/server/request-security";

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
  if (!validInitialOperatorPayload(body, false)) return passkeyFailureResponse(400);

  try {
    const reply = await operatorIdentityRequest(config, identityOperations.beginInitialOperatorPasskeyRegistration, {
      headers: { "Content-Type": "application/json" }, body: raw,
    });
    if (reply.status !== 200) return passkeyFailureResponse(reply.status, true);
    const options = parseInitialOperatorOptions(await boundedResponseJSON(reply));
    if (!options) return passkeyFailureResponse(503);
    return NextResponse.json(options, { status: 200, headers: privateResponseHeaders });
  } catch {
    return passkeyFailureResponse(503);
  }
}

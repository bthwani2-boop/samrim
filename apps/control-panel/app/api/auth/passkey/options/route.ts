import { identityOperations } from "@bthwani/identity";
import { NextResponse } from "next/server";
import { isTrustedOperatorRequest, resolveIsolatedOperatorConfig } from "../../../../../src/server/operator-passkey-config";
import { boundedResponseJSON, isEmptyRequestBody, operatorIdentityRequest } from "../../../../../src/server/operator-passkey-transport";
import { parsePasskeyOptions } from "../../../../../src/features/access/operator-passkey-validation";
import { passkeyFailureResponse, privateResponseHeaders, unavailableSessionResponse } from "../../../../../src/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return unavailableSessionResponse();
  if (!isTrustedOperatorRequest(request, config) || !(await isEmptyRequestBody(request))) {
    return passkeyFailureResponse(400);
  }

  try {
    const reply = await operatorIdentityRequest(config, identityOperations.beginOperatorPasskeyAuthentication, {});
    if (reply.status !== 200) return passkeyFailureResponse(reply.status);
    const options = parsePasskeyOptions(await boundedResponseJSON(reply));
    if (!options) return passkeyFailureResponse(503);
    return NextResponse.json(options, { status: 200, headers: privateResponseHeaders });
  } catch {
    return passkeyFailureResponse(503);
  }
}

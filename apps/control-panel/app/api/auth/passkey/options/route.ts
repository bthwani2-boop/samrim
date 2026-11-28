import { privateResponseHeaders as privateHeaders } from "../../../../../src/server/request-security";
import { identityOperations } from "@bthwani/identity";
import { NextResponse } from "next/server";
import { isTrustedOperatorRequest, resolveIsolatedOperatorConfig } from "../../../../../src/server/operator-passkey-config";
import { boundedResponseJSON, isEmptyRequestBody, operatorIdentityRequest } from "../../../../../src/server/operator-passkey-transport";
import { parsePasskeyOptions } from "../../../../../src/server/operator-passkey-validation";
import { unavailableSessionResponse } from "../../../../../src/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";


export async function POST(request: Request) {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return unavailableSessionResponse();
  if (!isTrustedOperatorRequest(request, config) || !(await isEmptyRequestBody(request))) {
    return NextResponse.json({ code: "INVALID_REQUEST" }, { status: 400, headers: privateHeaders });
  }
  try {
    const upstream = await operatorIdentityRequest(
      config,
      identityOperations.beginOperatorPasskeyAuthentication,
      {},
    );
    if (upstream.status !== 200) {
      return NextResponse.json({ code: "OWNER_UNAVAILABLE" }, { status: 503, headers: privateHeaders });
    }
    const options = parsePasskeyOptions(await boundedResponseJSON(upstream));
    if (!options) {
      return NextResponse.json({ code: "OWNER_UNAVAILABLE" }, { status: 503, headers: privateHeaders });
    }
    return NextResponse.json(options, { status: 200, headers: privateHeaders });
  } catch {
    return NextResponse.json({ code: "OWNER_UNAVAILABLE" }, { status: 503, headers: privateHeaders });
  }
}

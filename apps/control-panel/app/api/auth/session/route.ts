import {
  IdentityClientError,
  isIdentityCredential,
  readVerifiedIdentitySession,
  revokePersistentIdentitySession,
  revokeVerifiedIdentitySession,
  rotatePersistentIdentitySession,
} from "@bthwani/identity";
import { type NextRequest, NextResponse } from "next/server";
import { readOperatorAccessState, readOriginalOperatorPermissionState } from "../../../../src/server/operator-passkey-access";
import { isTrustedOperatorLoopbackTarget, isTrustedOperatorRequest, type OperatorPasskeyConfig, operatorCredentialNames, resolveIsolatedOperatorConfig } from "../../../../src/server/operator-passkey-config";
import { isEmptyRequestBody } from "../../../../src/server/operator-passkey-transport";
import { cookieLifetimeSeconds } from "../../../../src/server/operator-passkey-validation";
import { privateResponseHeaders as privateHeaders, unavailableSessionResponse } from "../../../../src/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";


// This endpoint is enabled only for isolated loopback HTTP.
const cookieOptions = { path: "/", httpOnly: true, secure: false, sameSite: "strict" as const };
type Rotation = Awaited<ReturnType<typeof rotatePersistentIdentitySession>>;
type Access = Extract<Awaited<ReturnType<typeof readOperatorAccessState>>, {status: "verified"}>["access"];

function credential(request: NextRequest, name: string): string | undefined {
  const value = request.cookies.get(name)?.value;
  return isIdentityCredential(value) ? value : undefined;
}

function rejected(status: 400 | 401 | 503, clear?: OperatorPasskeyConfig): NextResponse {
  const code = status === 400 ? "INVALID_REQUEST" : status === 401 ? "UNAUTHORIZED" : "OWNER_UNAVAILABLE";
  const response = NextResponse.json({code}, {status, headers: privateHeaders});
  if (clear) clearCookies(response, clear);
  return response;
}

function clearCookies(response: NextResponse, config: OperatorPasskeyConfig): void {
  for (const name of Object.values(operatorCredentialNames(config))) {
    response.cookies.set(name, "", {...cookieOptions, maxAge: 0});
  }
}

function retainRotation(response: NextResponse, config: OperatorPasskeyConfig, rotation: Rotation): NextResponse {
  response.cookies.set(operatorCredentialNames(config).access, rotation.accessToken, {
    ...cookieOptions, maxAge: cookieLifetimeSeconds(rotation.sessionExpiresAt),
  });
  response.cookies.set(operatorCredentialNames(config).refresh, rotation.refreshToken, {
    ...cookieOptions, maxAge: Math.max(0, Math.floor((Date.parse(rotation.refreshExpiresAt) - Date.now()) / 1000)),
  });
  return response;
}

function denied(error: unknown): boolean {
  return error instanceof IdentityClientError && [401, 403].includes(error.status);
}

async function admitted(config: OperatorPasskeyConfig, bearer: string, access: Access): Promise<NextResponse> {
  const original = await readOriginalOperatorPermissionState(config, bearer, access.actorId);
  if (original.status !== "verified" && original.status !== "denied") return rejected(503);
  return NextResponse.json({
    authenticated: true, role: "operator", ...access, originalOperator: original.status === "verified",
  }, {status: 200, headers: privateHeaders});
}

// Identity alone revokes a family. An unavailable owner does not confirm
// revocation, but an unadmitted rotated credential must never reach cookies.
async function revokeCredential(
  config: OperatorPasskeyConfig, token: string,
  revoke: typeof revokePersistentIdentitySession,
): Promise<boolean> {
  try {
    await revoke(config.identityOrigin, token, AbortSignal.timeout(5000));
    return true;
  } catch (error) {
    return error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED";
  }
}

async function restore(request: NextRequest, config: OperatorPasskeyConfig, expectedActorId?: string): Promise<NextResponse> {
  const refresh = credential(request, operatorCredentialNames(config).refresh);
  if (!refresh) return rejected(401);

  let rotation: Rotation;
  try {
    rotation = await rotatePersistentIdentitySession(config.identityOrigin, refresh, AbortSignal.timeout(5000));
  } catch (error) {
    // A pre-receipt owner outage may be recoverable; don't discard the only
    // retained credential merely because the owner cannot confirm rotation.
    return denied(error) ? rejected(401, config) : rejected(503);
  }

  try {
    const session = await readVerifiedIdentitySession(config.identityOrigin, rotation.accessToken, AbortSignal.timeout(5000));
    if (session.role !== "operator" || (expectedActorId && session.actorId !== expectedActorId)) {
      throw new IdentityClientError(403, "FORBIDDEN");
    }
    const state = await readOperatorAccessState(config, rotation.accessToken);
    if (state.status === "signed-out" || (state.status === "verified" && state.access.actorId !== session.actorId)) {
      throw new IdentityClientError(403, "FORBIDDEN");
    }
    // Only a verified principal can retain rotated credentials during a grant
    // owner outage. No workspace state is admitted until all reads succeed.
    const response = state.status === "verified"
      ? await admitted(config, rotation.accessToken, state.access) : rejected(503);
    return retainRotation(response, config, rotation);
  } catch (error) {
    // Rotation already consumed the previous refresh. Retire both browser
    // cookies and attempt cleanup of the actual received family, even when
    // verification or cleanup cannot be confirmed.
    await revokeCredential(config, rotation.refreshToken, revokePersistentIdentitySession);
    return rejected(denied(error) ? 401 : 503, config);
  }
}

export async function GET(request: NextRequest) {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return unavailableSessionResponse();
  if (!isTrustedOperatorLoopbackTarget(request, config.browserOrigin)) return rejected(400);

  const bearer = credential(request, operatorCredentialNames(config).access);
  if (!bearer) return restore(request, config);
  try {
    const state = await readOperatorAccessState(config, bearer);
    if (state.status === "signed-out") return restore(request, config);
    if (state.status !== "verified") return rejected(503);
    if (cookieLifetimeSeconds(state.access.sessionExpiresAt) <= 90 && credential(request, operatorCredentialNames(config).refresh)) {
      return restore(request, config, state.access.actorId);
    }
    return admitted(config, bearer, state.access);
  } catch {
    return rejected(503);
  }
}

export async function POST(request: NextRequest) {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return unavailableSessionResponse();
  if (!isTrustedOperatorRequest(request, config) || !(await isEmptyRequestBody(request))) return rejected(400);

  // Both credentials use Identity's canonical receipt validation. Preserve
  // retry credentials until every presented credential is confirmed revoked
  // or rejected by the owner; an unknown reply is not a logout.
  const refresh = credential(request, operatorCredentialNames(config).refresh);
  if (refresh && !await revokeCredential(config, refresh, revokePersistentIdentitySession)) return rejected(503);

  const bearer = credential(request, operatorCredentialNames(config).access);
  if (bearer && !await revokeCredential(config, bearer, revokeVerifiedIdentitySession)) return rejected(503);
  const response = new NextResponse(null, {status: 204, headers: privateHeaders});
  clearCookies(response, config);
  return response;
}

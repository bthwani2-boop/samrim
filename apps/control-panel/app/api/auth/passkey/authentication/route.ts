import { establishPersistentIdentitySession, identityOperations, revokeVerifiedIdentitySession } from "@bthwani/identity";
import { NextResponse } from "next/server";
import { isTrustedOperatorRequest, OPERATOR_COOKIE, OPERATOR_REFRESH_COOKIE, resolveIsolatedOperatorConfig } from "../../../../../src/server/operator-passkey-config";
import { boundedRequestBody, boundedResponseJSON, operatorIdentityRequest } from "../../../../../src/server/operator-passkey-transport";
import { cookieLifetimeSeconds, parseIssuedOperatorToken, parseVerifiedOperatorPrincipal, validAssertion } from "../../../../../src/server/operator-passkey-validation";
import { passkeyFailureResponse, privateResponseHeaders, unavailableSessionResponse } from "../../../../../src/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return unavailableSessionResponse();
  if (!isTrustedOperatorRequest(request, config) ||
      request.headers.get("content-type")?.toLowerCase() !== "application/json") {
    return passkeyFailureResponse(400);
  }
  const raw = await boundedRequestBody(request);
  if (raw === null) return passkeyFailureResponse(400);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return passkeyFailureResponse(400);
  }
  if (!validAssertion(body)) return passkeyFailureResponse(400);

  let undelivered: string | null = null;
  try {
    const auth = await operatorIdentityRequest(config, identityOperations.finishOperatorPasskeyAuthentication, {
      headers: { "Content-Type": "application/json" }, body: raw,
    });
    if (auth.status !== 200) return passkeyFailureResponse(auth.status, true);
    const issued = parseIssuedOperatorToken(await boundedResponseJSON(auth));
    if (!issued) return passkeyFailureResponse(503);
    undelivered = issued.accessToken;

    const owner = await operatorIdentityRequest(config, identityOperations.getVerifiedIdentitySession, {
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });
    // A failure after issuance is not a caller rejection.
    if (owner.status !== 200 ||
        !parseVerifiedOperatorPrincipal(await boundedResponseJSON(owner), issued)) {
      return passkeyFailureResponse(503);
    }

    const persistent = await establishPersistentIdentitySession(config.identityOrigin, issued.accessToken,
      AbortSignal.timeout(5000));
    const maxAge = cookieLifetimeSeconds(issued.sessionExpiresAt);
    if (maxAge <= 0) return passkeyFailureResponse(503);

    const response = NextResponse.json({ authenticated: true }, { status: 200, headers: privateResponseHeaders });
    // Only the isolated loopback HTTP configuration admits this route.
    response.cookies.set(OPERATOR_REFRESH_COOKIE, persistent.refreshToken, {
      path: "/", httpOnly: true, secure: false, sameSite: "strict",
      maxAge: Math.max(0, Math.floor((Date.parse(persistent.refreshExpiresAt) - Date.now()) / 1000)),
    });
    response.cookies.set(OPERATOR_COOKIE, issued.accessToken, {
      path: "/", httpOnly: true, secure: false, sameSite: "strict", maxAge,
    });
    undelivered = null;
    return response;
  } catch {
    return passkeyFailureResponse(503);
  } finally {
    if (undelivered !== null) {
      await revokeVerifiedIdentitySession(config.identityOrigin, undelivered, AbortSignal.timeout(2000)).catch(() => undefined);
    }
  }
}

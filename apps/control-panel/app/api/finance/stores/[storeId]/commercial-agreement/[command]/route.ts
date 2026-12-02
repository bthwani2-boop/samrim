import { isPublicId } from "@bthwani/dsh";
import { readBoundedJSON } from "@bthwani/http-json";
import { prepareFinanceAgreementDecision, prepareFinanceAgreementProposal, recordIsolatedFinanceAgreementDecision, recordIsolatedFinanceAgreementProposal, WltDecisionError, WltProposalError } from "@bthwani/wlt";
import { currentOperatorAccessState, currentOperatorCredential } from "../../../../../../../src/server/current-operator-access";
import { readOperatorAccessState } from "../../../../../../../src/server/operator-passkey-access";
import { isolatedOperatorOrigin, isTrustedOperatorRequest, resolveIsolatedOperatorConfig } from "../../../../../../../src/server/operator-passkey-config";
import { privateResponseHeaders as headers } from "../../../../../../../src/server/request-security";

export const runtime = "nodejs";
const reply = (status: number, code: string) => Response.json({ code }, { status, headers });

export async function POST(request: Request, { params }: { params: Promise<{ storeId: string; command: string }> }) {
  const config = resolveIsolatedOperatorConfig(process.env);
  const origin = isolatedOperatorOrigin(process.env.OPERATOR_FINANCE_WLT_ORIGIN);
  if (!config || !origin?.startsWith("http://127.0.0.1:")) return reply(503, "OWNER_UNAVAILABLE");
  if (!isTrustedOperatorRequest(request, config) || new URL(request.url).search || request.headers.has("Authorization")) {
    return reply(403, "FORBIDDEN");
  }
  const { storeId, command } = await params;
  if (!isPublicId(storeId) || (command !== "proposals" && command !== "decisions")) return reply(400, "INVALID_REQUEST");
  const state = await currentOperatorAccessState();
  if (state.status !== "verified") {
    return state.status === "signed-out" ? reply(401, "UNAUTHENTICATED") : reply(503, "OWNER_UNAVAILABLE");
  }
  const { actorId, grants } = state.access;
  if (!grants.includes("finance") || request.headers.get("X-BThwani-Operator") !== encodeURIComponent(actorId)) return reply(403, "FORBIDDEN");
  const bearer = await currentOperatorCredential();
  if (!bearer) return reply(401, "UNAUTHENTICATED");
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6500)]);
  try {
    const body = await readBoundedJSON(request, { direction: "request", signal, maxBytes: 4096, timeoutMs: 2000 });
    if (command === "proposals") {
      await recordIsolatedFinanceAgreementProposal(origin, bearer, storeId, prepareFinanceAgreementProposal(body), signal);
    } else {
      await recordIsolatedFinanceAgreementDecision(origin, bearer, storeId, prepareFinanceAgreementDecision(body), signal);
    }
    const after = await readOperatorAccessState(config, bearer);
    if (signal.aborted || after.status !== "verified" || after.access.actorId !== actorId || !after.access.grants.includes("finance")) {
      return reply(503, "OPERATION_RESULT_UNKNOWN");
    }
    return new Response(null, { status: 204, headers });
  } catch (error) {
    if ((error instanceof WltDecisionError || error instanceof WltProposalError) && error.outcome !== "UNCONFIRMED" &&
        [400, 401, 403, 404, 409].includes(error.status)) return reply(error.status, "AGREEMENT_COMMAND_REJECTED");
    return reply(503, "OPERATION_RESULT_UNKNOWN");
  }
}

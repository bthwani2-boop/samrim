import {
  type CityFulfillmentRelation,
  DshPublicError, getCityDeliveryPolicy, getCityFulfillmentPolicy, getCityStoreOperationalPolicy,
  isCityDeliveryPolicyChange, isCityDeliveryPolicyPreviewInput, isCityFulfillmentPolicyChange,
  listCityStoreOperationalPolicyHistory, prepareCityStoreOperationalPolicyChange,
  previewCityDeliveryPolicy, replaceCityDeliveryPolicy, replaceCityFulfillmentPolicy, replaceCityStoreOperationalPolicy,
} from "@bthwani/dsh";
import { cookies } from "next/headers";
import { type NextRequest, NextResponse } from "next/server";
import { currentOperatorAccessState } from "../../../../../src/server/current-operator-access";
import { isolatedOperatorOrigin, isTrustedOperatorLoopbackTarget, OPERATOR_COOKIE, resolveIsolatedOperatorConfig } from "../../../../../src/server/operator-passkey-config";
import { boundedRequestBody, isEmptyRequestBody } from "../../../../../src/server/operator-passkey-transport";
import { privateResponseHeaders as privateHeaders, unavailableSessionResponse } from "../../../../../src/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = Readonly<{ params: Promise<{ cityid: string }> }>;
type Selection =
  | { kind: "operational" | "delivery" | "preview" }
  | { kind: "history"; before?: string }
  | { kind: "fulfillment"; relation: CityFulfillmentRelation };

const cityIdRule = /^[a-z0-9-]{1,64}$/;

function error(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers: privateHeaders });
}

function select(request: NextRequest): Selection | null {
  const query = new URL(request.url).search;
  if (request.method === "POST") return query === "" ? { kind: "preview" } : null;
  if (request.method !== "GET" && request.method !== "PATCH") return null;
  if (query === "") return { kind: "operational" };
  if (query === "?delivery=1") return { kind: "delivery" };
  if (query === "?fulfillment=DIRECT") return { kind: "fulfillment", relation: "DIRECT" };
  if (query === "?fulfillment=MARKETPLACE") return { kind: "fulfillment", relation: "MARKETPLACE" };
  const history = request.method === "GET" && /^\?history=1&limit=10(?:&beforeVersion=([1-9][0-9]{0,15}))?$/.exec(query);
  if (!history) return null;
  return history[1] ? { kind: "history", before: history[1] } : { kind: "history" };
}

async function forward(request: NextRequest, context: Context): Promise<NextResponse> {
  const config = resolveIsolatedOperatorConfig(process.env);
  const dshOrigin = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  if (!config) return unavailableSessionResponse();
  if (!dshOrigin) return error("DSH_OWNER_UNAVAILABLE", 503);
  const { cityid: cityId } = await context.params;
  const selection = select(request);
  const mutation = request.method !== "GET";
  if (!cityIdRule.test(cityId) || !selection ||
      (mutation && request.headers.get("origin") !== config.browserOrigin) ||
      request.headers.get("sec-fetch-site") === "cross-site" ||
      !isTrustedOperatorLoopbackTarget(request, config.browserOrigin, selection.kind !== "preview")) {
    return error("INVALID_REQUEST", 400);
  }
  const state = await currentOperatorAccessState();
  if (state.status !== "verified") {
    return state.status === "signed-out" ? error("UNAUTHORIZED", 401) : unavailableSessionResponse();
  }
  const { access } = state;
  if (!access.grants.includes("platform_policies") ||
      request.headers.get("X-BThwani-Operator") !== encodeURIComponent(access.actorId)) {
    return error("FORBIDDEN", 403);
  }
  const bearer = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!bearer || !/^[A-Za-z0-9_-]{43}$/.test(bearer)) return error("UNAUTHORIZED", 401);

  let input: unknown;
  if (mutation) {
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
      return error("INVALID_REQUEST", 400);
    }
    const raw = await boundedRequestBody(request, selection.kind === "fulfillment" ? 4096 : 8192);
    if (!raw) return error("INVALID_REQUEST", 400);
    try {
      input = JSON.parse(raw);
      // The new same-origin fulfillment consumer emits a canonical JSON.stringify
      // document. Refuse ambiguous/duplicate representations before reserialization.
      if (selection.kind === "fulfillment" &&
          (raw !== JSON.stringify(input) || !isCityFulfillmentPolicyChange(input))) return error("INVALID_REQUEST", 400);
    } catch { return error("INVALID_REQUEST", 400); }
  } else if (!await isEmptyRequestBody(request)) {
    return error("INVALID_REQUEST", 400);
  }

  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    let result: unknown;
    switch (selection.kind) {
      case "preview":
        if (!isCityDeliveryPolicyPreviewInput(input)) return error("INVALID_REQUEST", 400);
        result = await previewCityDeliveryPolicy(dshOrigin, cityId, bearer, input, signal);
        break;
      case "history":
        result = await listCityStoreOperationalPolicyHistory(dshOrigin, cityId, bearer, 10, selection.before, signal);
        break;
      case "delivery":
        if (mutation) {
          if (!isCityDeliveryPolicyChange(input)) return error("INVALID_REQUEST", 400);
          result = await replaceCityDeliveryPolicy(dshOrigin, cityId, bearer, input, signal);
        } else result = await getCityDeliveryPolicy(dshOrigin, cityId, bearer, signal);
        break;
      case "fulfillment":
        if (mutation) {
          if (!isCityFulfillmentPolicyChange(input)) return error("INVALID_REQUEST", 400);
          const receipt = await replaceCityFulfillmentPolicy(dshOrigin, cityId, selection.relation, bearer, input, signal);
          if (receipt.policy.changedByActor !== access.actorId) return error("DSH_OWNER_UNAVAILABLE", 503);
          result = receipt;
        } else result = await getCityFulfillmentPolicy(dshOrigin, cityId, selection.relation, bearer, signal);
        break;
      case "operational":
        if (mutation) {
          const change = prepareCityStoreOperationalPolicyChange(input);
          const receipt = await replaceCityStoreOperationalPolicy(dshOrigin, cityId, bearer, change, signal);
          if (receipt.policy.changedByActor !== access.actorId) return error("DSH_OWNER_UNAVAILABLE", 503);
          result = receipt;
        } else result = await getCityStoreOperationalPolicy(dshOrigin, cityId, bearer, signal);
        break;
    }
    if (signal.aborted) return error("DSH_OWNER_UNAVAILABLE", 503);
    return NextResponse.json(result, { status: 200, headers: privateHeaders });
  } catch (cause) {
    if (cause instanceof DshPublicError) {
      if (cause.status === 400) return error("INVALID_REQUEST", 400);
      if (cause.status === 401) return error("UNAUTHORIZED", 401);
      if (cause.status === 403) return error("FORBIDDEN", 403);
      if (cause.status === 409) return error("VERSION_CONFLICT", 409);
    }
    // A mutation can already be committed. The browser retains its exact key.
    return error("DSH_OWNER_UNAVAILABLE", 503);
  }
}

export async function GET(request: NextRequest, context: Context) { return forward(request, context); }
export async function PATCH(request: NextRequest, context: Context) { return forward(request, context); }
export async function POST(request: NextRequest, context: Context) { return forward(request, context); }

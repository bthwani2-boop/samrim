import {
  DshPublicError, listOperatorCaptainInterest,
  markOperatorCaptainInterestContacted,
} from "@bthwani/dsh";
import { isIdentityCredential } from "@bthwani/identity";
import { headers } from "next/headers";
import { captainInterestRoute, parseCaptainInterestQuery } from "../../../../src/features/captains/captain-interest-query";
import CaptainInterestWorkspace from "../../../../src/features/captains/captain-interest-workspace";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { currentOperatorAccessState, currentOperatorCredential } from "../../../../src/server/current-operator-access";
import { readOperatorAccessState } from "../../../../src/server/operator-passkey-access";
import { isolatedOperatorOrigin, resolveIsolatedOperatorConfig } from "../../../../src/server/operator-passkey-config";

type Query = Record<string, string | string[] | undefined>;
type ContactResult = "confirmed" | "denied" | "rejected" | "unknown";
const route = captainInterestRoute;

async function connection(mutation: boolean) {
  const config = resolveIsolatedOperatorConfig(process.env);
  const origin = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  if (!config || !origin) return { status: "unavailable" } as const;
  const request = await headers();
  const host = new URL(config.browserOrigin).host;
  const forwardedHost = request.get("x-forwarded-host");
  const forwardedProto = request.get("x-forwarded-proto");
  const site = request.get("sec-fetch-site");
  const source = request.get("origin");
  if (request.get("host") !== host || request.get("x-bthwani-route") !== route ||
      (forwardedHost !== null && forwardedHost !== host) ||
      (forwardedProto !== null && forwardedProto !== "http") ||
      (source !== null && source !== config.browserOrigin) ||
      (site !== null && site !== "same-origin" && site !== "none") ||
      (mutation && source !== config.browserOrigin) ||
      ["authorization", "x-actor-id", "x-operator-role", "x-role"].some(name => request.has(name))) {
    return { status: "denied" } as const;
  }
  const bearer = await currentOperatorCredential();
  if (!isIdentityCredential(bearer)) return { status: "denied" } as const;
  // A Server Component shares the canonical owner receipt for this render.
  // A Server Action must independently authorize its command, never reuse a
  // presentation decision from a previous document or an actor-bound draft.
  const state = mutation
    ? await readOperatorAccessState(config, bearer)
    : await currentOperatorAccessState();
  if (state.status === "unavailable") return { status: "unavailable" } as const;
  if (state.status !== "verified" || !state.access.grants.includes("operations")) return { status: "denied" } as const;
  return { status: "available", origin, bearer, actorId: state.access.actorId } as const;
}

async function contactCandidate(expectedActor: string, id: number): Promise<ContactResult> {
  "use server";
  if (!Number.isSafeInteger(id) || id < 1) return "rejected";
  const owner = await connection(true);
  if (owner.status === "denied" || (owner.status === "available" && owner.actorId !== expectedActor)) return "denied";
  if (owner.status !== "available") return "unknown";
  const signal = AbortSignal.timeout(5000);
  try {
    await markOperatorCaptainInterestContacted(owner.origin, owner.bearer, id, signal);
    signal.throwIfAborted();
    return "confirmed";
  } catch (error) {
    if (error instanceof DshPublicError) {
      if (error.status === 401 || error.status === 403) return "denied";
      if (error.status === 400 || error.status === 404) return "rejected";
    }
    return "unknown";
  }
}

export default async function Page({ searchParams }: Readonly<{ searchParams: Promise<Query> }>) {
  const owner = await connection(false);
  if (owner.status !== "available") {
    return <WorkspaceUnavailable title="تسجيلات الكباتن" description={owner.status === "denied"
      ? "تتطلب مراجعة التسجيلات جلسة سارية وصلاحية العمليات."
      : "الاتصال بخدمة التسجيلات غير متاح حاليًا."} reason={owner.status === "denied" ? "access-unverified" : "read-unavailable"} />;
  }
  const filter = parseCaptainInterestQuery(await searchParams);
  if (!filter) return <main><h1>تسجيلات الكباتن</h1><p role="alert">معاملات البحث غير صالحة.</p><a href={route}>الصفحة الأولى</a></main>;
  const action = contactCandidate.bind(null, owner.actorId);
  try {
    const page = await listOperatorCaptainInterest(owner.origin, owner.bearer, { ...filter, signal: AbortSignal.timeout(5000) });
    return <CaptainInterestWorkspace key={owner.actorId} filter={filter} page={page} contact={action} />;
  } catch (error) {
    const denied = error instanceof DshPublicError && (error.status === 401 || error.status === 403);
    return <CaptainInterestWorkspace key={owner.actorId} filter={filter} page={null} contact={action}
      error={denied ? "لا تملك جلسة تشغيل وصلاحية العمليات المطلوبة." : "تعذّر تحميل التسجيلات من خدمة بثواني."} />;
  }
}

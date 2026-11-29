import {
  type CaptainVehicleType, captainVehicleTypes, DshPublicError, listOperatorCaptainInterest,
  markOperatorCaptainInterestContacted, type OperatorCaptainInterestFilter,
} from "@bthwani/dsh";
import { cookies, headers } from "next/headers";
import CaptainInterestWorkspace from "../../../../src/features/captains/captain-interest-workspace";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { readOperatorAccessState } from "../../../../src/server/operator-passkey-access";
import { isolatedOperatorOrigin, OPERATOR_COOKIE, resolveIsolatedOperatorConfig } from "../../../../src/server/operator-passkey-config";

type Query = Record<string, string | string[] | undefined>;
type ContactResult = "confirmed" | "denied" | "rejected" | "unknown";
const route = "/captains/registrations";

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
  const bearer = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!bearer || !/^[A-Za-z0-9_-]{43}$/.test(bearer)) return { status: "denied" } as const;
  const state = await readOperatorAccessState(config, bearer);
  if (state.status === "unavailable") return { status: "unavailable" } as const;
  if (state.status !== "verified" || !state.access.grants.includes("operations")) return { status: "denied" } as const;
  return { status: "available", origin, bearer, actorId: state.access.actorId } as const;
}

function filterFrom(query: Query): OperatorCaptainInterestFilter | null {
  if (Object.keys(query).some(key => !["city", "vehicle", "contacted", "before"].includes(key))) return null;
  const { city, vehicle, contacted, before } = query;
  if ((city !== undefined && (typeof city !== "string" || city.trim() !== city || city.length < 2 || city.length > 80)) ||
      (vehicle !== undefined && (typeof vehicle !== "string" || !captainVehicleTypes.includes(vehicle as CaptainVehicleType))) ||
      (contacted !== undefined && contacted !== "true" && contacted !== "false") ||
      (before !== undefined && (typeof before !== "string" || !/^[1-9][0-9]*$/.test(before) || !Number.isSafeInteger(Number(before))))) return null;
  const filter: OperatorCaptainInterestFilter = {
    limit: 20,
    ...(typeof city === "string" ? { city } : {}),
    ...(typeof vehicle === "string" ? { vehicle: vehicle as CaptainVehicleType } : {}),
    ...(typeof contacted === "string" ? { contacted: contacted === "true" } : {}),
    ...(typeof before === "string" ? { before: Number(before) } : {}),
  };
  const wire = new URLSearchParams(Object.entries(filter).map(([key, value]) => [key, String(value)]));
  return wire.toString().length <= 512 ? filter : null;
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
      ? "تتطلب مراجعة التسجيلات جلسة تشغيل وصلاحية العمليات لدى Identity."
      : "الاتصال بخدمة التسجيلات غير متاح حاليًا."} owner={owner.status === "denied" ? "Identity" : "DSH"} />;
  }
  const filter = filterFrom(await searchParams);
  if (!filter) return <main><h1>تسجيلات الكباتن</h1><p role="alert">معاملات البحث غير صالحة.</p><a href={route}>الصفحة الأولى</a></main>;
  const action = contactCandidate.bind(null, owner.actorId);
  try {
    const page = await listOperatorCaptainInterest(owner.origin, owner.bearer, { ...filter, signal: AbortSignal.timeout(5000) });
    if (page.nextCursor !== undefined && (!Number.isSafeInteger(Number(page.nextCursor)) ||
        (filter.before !== undefined && Number(page.nextCursor) >= filter.before))) throw new Error("Invalid owner cursor");
    return <CaptainInterestWorkspace key={owner.actorId} filter={filter} page={page} contact={action} />;
  } catch (error) {
    const denied = error instanceof DshPublicError && (error.status === 401 || error.status === 403);
    return <CaptainInterestWorkspace key={owner.actorId} filter={filter} page={null} contact={action}
      error={denied ? "لا تملك جلسة تشغيل وصلاحية العمليات المطلوبة." : "تعذّر تحميل التسجيلات من خدمة بثواني."} />;
  }
}

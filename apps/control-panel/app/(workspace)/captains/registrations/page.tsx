import { createBrowserCaptainInterest,
  DshPublicError, dshDevelopmentBrowserOrigin,
} from "@bthwani/dsh";
import type { BrowserIdentitySession, BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { useMemo } from "react";
import { Link } from "react-router";
import { captainInterestRoute, parseCaptainInterestQuery } from "../../../../src/features/captains/captain-interest-query";
import CaptainInterestWorkspace from "../../../../src/features/captains/captain-interest-workspace";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";

type Query = Record<string, string | string[] | undefined>;
type ContactResult = "confirmed" | "denied" | "rejected" | "unknown";
const route = captainInterestRoute;

async function contactCandidate(session: BrowserIdentitySession, id: number): Promise<ContactResult> {
  if (!Number.isSafeInteger(id) || id < 1) return "rejected";
  const signal = AbortSignal.timeout(10000);
  try {
    await createBrowserCaptainInterest(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).contact(signal, id);
    signal.throwIfAborted();
    return "confirmed";
  } catch (error) {
    if (error instanceof DshPublicError) {
      if ([401,403].includes(error.status)) return "denied";
      if ([400,404].includes(error.status)) return "rejected";
    }
    return "unknown";
  }
}

async function load({ searchParams }: Readonly<{ searchParams: Query }>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const owner = { actorId: browserAccess.session.actorId, status: browserAccess.grants.includes("operations") ? "available" : "denied" } as const;
  if (owner.status !== "available") {
    return <WorkspaceUnavailable title="تسجيلات الكباتن" description={owner.status === "denied"
      ? "تتطلب مراجعة التسجيلات جلسة سارية وصلاحية العمليات."
      : "الاتصال بخدمة التسجيلات غير متاح حاليًا."} reason={owner.status === "denied" ? "access-unverified" : "read-unavailable"} />;
  }
  const filter = parseCaptainInterestQuery(searchParams);
  if (!filter) return <main><h1>تسجيلات الكباتن</h1><p role="alert">معاملات البحث غير صالحة.</p><Link to={route}>الصفحة الأولى</Link></main>;
  const action = contactCandidate.bind(null, browserAccess.session);
  try {
    const page = (await createBrowserCaptainInterest(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, browserAccess.session).list(signal, filter)).value;
    return <CaptainInterestWorkspace key={owner.actorId} filter={filter} page={page} contact={action} />;
  } catch (error) {
    const denied = error instanceof DshPublicError && (error.status === 401 || error.status === 403);
    return <CaptainInterestWorkspace key={owner.actorId} filter={filter} page={null} contact={action}
      error={denied ? "لا تملك جلسة تشغيل وصلاحية العمليات المطلوبة." : "تعذّر تحميل التسجيلات من خدمة بثواني."} />;
  }
}

export default function Page() { const searchParams = useRouteQuery(); const input = useMemo(() => ({ searchParams }), [searchParams]); return <OperatorOwnerView input={input} load={load} />; }

import { isCaptainStandingActorId } from "@bthwani/dsh";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { useMemo } from "react";
import { useParams } from "react-router";
import CaptainStandingDetail from "../../../../src/features/captains/captain-standing-detail";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";

async function load({ params }: Readonly<{ params: { actorId: string } }>, browserAccess: BrowserOperatorWorkspaceAccess) {
  const { actorId } = params;
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("operations")) {
    return <WorkspaceUnavailable title="ملف الكابتن" description="تتطلب مراجعة الكابتن صلاحية العمليات الحالية." reason="access-unverified" />;
  }
  if (!isCaptainStandingActorId(actorId)) return <WorkspaceUnavailable title="ملف الكابتن" description="معرف الكابتن غير صالح." reason="read-unavailable" />;
  return <CaptainStandingDetail key={JSON.stringify([access.actorId, access.familyId, actorId])}
    actorId={actorId} session={browserAccess.session} />;
}

export default function Page() { const { actorId = "" } = useParams<{ actorId: string }>(); const input = useMemo(() => ({ params: { actorId } }), [actorId]); return <OperatorOwnerView input={input} load={load} />; }

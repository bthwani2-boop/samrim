"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import CaptainsWorkspace from "../../../src/features/captains/captains-workspace";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";

async function load(_input: null, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("operations")) {
    return <WorkspaceUnavailable title="الكباتن" description="تتطلب مراجعة الكابتن صلاحية العمليات الحالية." reason="access-unverified" />;
  }
  return <CaptainsWorkspace key={access.actorId} session={browserAccess.session} title="الكباتن" />;
}

export default function Page() { return <OperatorOwnerView input={null} load={load} />; }

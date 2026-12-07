"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import PoliciesWorkspace from "../../../src/features/policies/policies-workspace";
import { loadPolicyCities } from "../../../src/features/policies/policy-city-directory";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";


async function load(_input: null, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("platform_policies")) {
    return <WorkspaceUnavailable title="السياسات" description="يتطلب تحرير السياسات صلاحية سارية." reason="access-unverified" />;
  }
  const directory = await loadPolicyCities(signal);
  return <PoliciesWorkspace key={JSON.stringify([access.actorId, access.familyId])} session={browserAccess.session} directory={directory} />;
}

export default function Page() { return <OperatorOwnerView input={null} load={load} />; }

"use client";
import { type BrowserOperatorWorkspaceAccess, operatorOperationScopesPresent } from "@bthwani/identity";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import PoliciesWorkspace from "../../../src/features/policies/policies-workspace";
import { loadPolicyCities } from "../../../src/features/policies/policy-city-directory";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";


async function load(_input: null, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const { session } = browserAccess;
  if (!operatorOperationScopesPresent(browserAccess, "getCityStoreOperationalPolicy")) {
    return <WorkspaceUnavailable title="السياسات" description="تتطلب قراءة السياسات صلاحية سارية." reason="access-unverified" />;
  }
  const directory = await loadPolicyCities(signal);
  return <PoliciesWorkspace key={JSON.stringify([session.actorId, session.familyId])} access={browserAccess} directory={directory} />;
}

export default function Page() { return <OperatorOwnerView input={null} load={load} />; }

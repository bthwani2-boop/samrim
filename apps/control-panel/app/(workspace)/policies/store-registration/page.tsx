"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { loadPolicyCities } from "../../../../src/features/policies/policy-city-directory";
import StoreRegistrationPolicyEditor from "../../../../src/features/policies/store-registration-policy-editor";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";


async function load(_input: null, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("platform_policies")) {
    return <WorkspaceUnavailable title="سياسة قبول المتاجر"
      description="يتطلب تعديل قبول المتاجر جلسة سارية وصلاحية إدارة السياسات."
      reason="access-unverified" />;
  }
  const directory = await loadPolicyCities(signal);
  return <StoreRegistrationPolicyEditor key={JSON.stringify([access.actorId, access.familyId])} session={browserAccess.session} directory={directory} />;
}

export default function Page() { return <OperatorOwnerView input={null} load={load} />; }

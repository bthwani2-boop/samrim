"use client";
import { type BrowserOperatorWorkspaceAccess, operatorOperationScopesPresent } from "@bthwani/identity";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { loadPolicyCities } from "../../../../src/features/policies/policy-city-directory";
import StoreRegistrationPolicyEditor from "../../../../src/features/policies/store-registration-policy-editor";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";


async function load(_input: null, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const { session } = browserAccess;
  if (!operatorOperationScopesPresent(browserAccess, "getOperatorStoreRegistrationPolicy")) {
    return <WorkspaceUnavailable title="سياسة قبول المتاجر"
      description="تتطلب قراءة سياسة قبول المتاجر جلسة سارية وصلاحية قراءة السياسات."
      reason="access-unverified" />;
  }
  const directory = await loadPolicyCities(signal);
  return <StoreRegistrationPolicyEditor key={JSON.stringify([session.actorId, session.familyId])} session={session}
    canChange={operatorOperationScopesPresent(browserAccess, "changeOperatorStoreRegistrationPolicy")} directory={directory} />;
}

export default function Page() { return <OperatorOwnerView input={null} load={load} />; }

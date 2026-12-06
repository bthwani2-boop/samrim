"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";
import StoresWorkspace from "../../../src/features/stores/stores-workspace";
import PublicMarketOverview from "../../../src/features/workspace/public-market-overview";


async function load({ searchParams }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("merchant")) {
    return <WorkspaceUnavailable title="التجار والمتاجر"
      description="يتطلب هذا العرض صلاحية إدارة التجار الحالية." reason="access-unverified" />;
  }
  return <StoresWorkspace title="إدارة التجار والمتاجر" marketOverview={
    <PublicMarketOverview searchParams={searchParams} canVisitStores={true}
      canVisitCatalog={false} action="/merchants" />
  } />;
}

export default function MerchantWorkspacePage(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }

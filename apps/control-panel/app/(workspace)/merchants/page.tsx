import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { useMemo } from "react";
import { useRouteQuery } from "../../../src/features/navigation/route-query";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";
import StoresWorkspace from "../../../src/features/stores/stores-workspace";
import PublicMarketOverview from "../../../src/features/workspace/public-market-overview";


async function load({ searchParams }: Readonly<{
  searchParams: Record<string, string | string[] | undefined>;
}>, browserAccess: BrowserOperatorWorkspaceAccess) {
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

export default function MerchantWorkspacePage() { const searchParams = useRouteQuery(); const input = useMemo(() => ({ searchParams }), [searchParams]); return <OperatorOwnerView input={input} load={load} />; }

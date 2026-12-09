import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { useMemo } from "react";
import { useRouteQuery } from "../../../src/features/navigation/route-query";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";

import HomeDashboard from "../../../src/features/workspace/home-dashboard";
import PublicMarketOverview from "../../../src/features/workspace/public-market-overview";


async function load({ searchParams }: Readonly<{
  searchParams: Record<string, string | string[] | undefined>;
}>, browserAccess: BrowserOperatorWorkspaceAccess) {
  // The layout gate is for navigation. Derive every read from the current
  // Identity session again; no private owner call is authorized by a tab.
  const originalOperator = browserAccess.originalOperator;
  const grants = browserAccess.grants;
  const canVisitStores = grants.includes("merchant");
  const canVisitCatalog = grants.includes("catalog");
  return <HomeDashboard grants={grants} originalOperator={originalOperator} marketOverview={
    (canVisitStores || canVisitCatalog)
      ? <PublicMarketOverview searchParams={searchParams}
          canVisitStores={canVisitStores} canVisitCatalog={canVisitCatalog} />
      : null
  } />;
}

export default function OperatorDashboardPage() { const searchParams = useRouteQuery(); const input = useMemo(() => ({ searchParams }), [searchParams]); return <OperatorOwnerView input={input} load={load} />; }

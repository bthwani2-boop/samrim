"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";

import HomeDashboard from "../../../src/features/workspace/home-dashboard";
import PublicMarketOverview from "../../../src/features/workspace/public-market-overview";


async function load({ searchParams }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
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

export default function OperatorDashboardPage(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }

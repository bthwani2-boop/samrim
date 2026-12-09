import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { useMemo } from "react";
import { useRouteQuery } from "../../../src/features/navigation/route-query";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../src/features/session/operator-owner-view";
import PublicMarketOverview from "../../../src/features/workspace/public-market-overview";


async function load({ searchParams }: Readonly<{
  searchParams: Record<string, string | string[] | undefined>;
}>, browserAccess: BrowserOperatorWorkspaceAccess) {
  // Marketing permission grants this workspace, not Store mutation or private Customer access.
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("marketing")) {
    return <WorkspaceUnavailable title="التسويق"
      description="يتطلب عرض التسويق جلسة سارية وصلاحية التسويق." reason="access-unverified" />;
  }
  return (
    <main>
      <h1>التسويق</h1>
      <p>عرض منشورات السوق من DSH للقراءة فقط. لا تمثل النتائج إحصاءات إجمالية أو صلاحية لتعديل المتاجر والعروض.</p>
      <PublicMarketOverview searchParams={searchParams}
        canVisitStores={false} canVisitCatalog={false}
        canViewPublicMarket={true} action="/marketing" />
    </main>
  );
}

export default function MarketingPage() { const searchParams = useRouteQuery(); const input = useMemo(() => ({ searchParams }), [searchParams]); return <OperatorOwnerView input={input} load={load} />; }

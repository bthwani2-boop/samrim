import { Fragment, type ReactNode, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { MerchantWorkspaceAccess } from "../access/entry-access";
import { type CatalogVisit, createCatalogVisit } from "./catalog-visit";

export default function CatalogVisitBoundary({ access, actorId, storeId, children }: Readonly<{
  access: MerchantWorkspaceAccess; actorId: string; storeId: string; children: (visit: CatalogVisit) => ReactNode;
}>) {
  const owner = useMemo(() => createCatalogVisit(actorId, storeId), [actorId, storeId]);
  const visit = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useLayoutEffect(() => owner.bindWorkspace(access), [owner, access]);
  return visit ? <Fragment key={JSON.stringify([actorId, storeId, visit.revision])}>{children(visit)}</Fragment> : null;
}

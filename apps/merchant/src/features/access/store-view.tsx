import { Fragment, type ReactNode, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { MerchantWorkspaceAccess } from "./entry-access";
import { createMerchantStoreViewLifetime, type MerchantStoreViewLifetime } from "./store-view-lifetime";

export default function MerchantStoreView({ access, actorId, storeId, children }: Readonly<{
  access: MerchantWorkspaceAccess; actorId: string; storeId: string; children: (visit: MerchantStoreViewLifetime) => ReactNode;
}>) {
  const owner = useMemo(() => createMerchantStoreViewLifetime(actorId, storeId), [actorId, storeId]);
  const visit = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useLayoutEffect(() => owner.bindWorkspace(access), [owner, access]);
  return visit ? <Fragment key={JSON.stringify([actorId, storeId, visit.revision])}>{children(visit)}</Fragment> : null;
}

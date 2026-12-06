import { useLayoutEffect, useSyncExternalStore } from "react";
import type { createPublicPageAccess } from "./public-page-access";

export function usePublicPage<T, Context>(owner: ReturnType<typeof createPublicPageAccess<T, Context>>) {
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useLayoutEffect(() => owner.open(), [owner]);
  return snapshot;
}

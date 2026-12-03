import { type MerchantWorkspaceAccess, merchantWorkspaceAdmitted } from "../access/entry-access.ts";

export type CatalogVisit = Readonly<{
  revision: number;
  current: () => boolean;
  request: () => AbortController;
}>;

// A presentation lease derived from the existing workspace owner. No new
// Identity or Store authorization, credential, or platform event source.
export function createCatalogVisit(actorId: string, storeId: string) {
  let binding: { source: MerchantWorkspaceAccess } | null = null;
  let active: { visit: CatalogVisit; parentVisit: object; requests: Set<AbortController> } | null = null;
  let revision = 0;
  const listeners = new Set<() => void>();

  function publish() { for (const listener of listeners) listener(); }
  function admitted(source: MerchantWorkspaceAccess) {
    const parent = source.getSnapshot();
    return merchantWorkspaceAdmitted(parent) && parent.session?.actorId === actorId &&
      parent.standing?.value.stores.some(store => store.id === storeId) ? parent.visit : null;
  }
  function retire() {
    const retired = active;
    if (!retired) return;
    active = null;
    for (const request of retired.requests) request.abort();
    retired.requests.clear();
    publish();
  }
  function bindWorkspace(source: MerchantWorkspaceAccess) {
    if (binding) throw new Error("CATALOG_VISIT_ALREADY_BOUND");
    const owned = { source };
    binding = owned;
    let unsubscribe: (() => void) | undefined;
    function reconcile() {
      if (binding !== owned) return;
      const parentVisit = admitted(source);
      if (active && active.parentVisit !== parentVisit) retire();
      if (binding !== owned || active) return;
      const fresh = admitted(source);
      if (!fresh) return;
      const requests = new Set<AbortController>();
      const current = () => binding === owned && active?.visit === visit && admitted(source) === fresh;
      const visit: CatalogVisit = Object.freeze({
        revision: ++revision,
        current,
        request() {
          const controller = new AbortController();
          if (!current()) controller.abort();
          else {
            requests.add(controller);
            controller.signal.addEventListener("abort", () => requests.delete(controller), { once: true });
          }
          return controller;
        },
      });
      active = { visit, parentVisit: fresh, requests };
      publish();
    }
    function stop() {
      if (binding !== owned) return;
      binding = null;
      try { unsubscribe?.(); } finally { retire(); }
    }
    try {
      unsubscribe = source.subscribe(reconcile);
      reconcile();
      return stop;
    } catch (error) { stop(); throw error; }
  }

  return {
    getSnapshot: () => active?.visit ?? null,
    getServerSnapshot: () => null,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace,
  };
}

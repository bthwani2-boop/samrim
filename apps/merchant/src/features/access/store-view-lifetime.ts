import { type MerchantSession, type MerchantStoreVisit, type MerchantWorkspaceAccess, merchantStoreVisit } from "./entry-access.ts";

export type MerchantStoreViewLifetime = Readonly<{
  revision: number;
  session: MerchantSession;
  current: () => boolean;
  store: () => MerchantStoreVisit["store"] | null;
  request: () => AbortController;
}>;

// A presentation lease derived from the existing workspace owner. No new
// Identity or Store authorization, credential, or platform event source.
type ReadLifecycle = Readonly<{
  load: (visit: MerchantStoreViewLifetime, request: AbortController, notice: string) => Promise<void>;
  conceal: () => void;
}>;
type Lifecycle = Readonly<{ changed?: () => void; read?: ReadLifecycle }>;

export function createMerchantStoreViewLifetime(actorId: string, storeId: string, lifecycle: Lifecycle = {}) {
  let binding: { source: MerchantWorkspaceAccess } | null = null;
  let active: { visit: MerchantStoreViewLifetime; parentVisit: object; session: MerchantSession; store: MerchantStoreVisit["store"]; requests: Set<AbortController>; reading: AbortController | null } | null = null;
  let revision = 0;
  const listeners = new Set<() => void>();

  // Reconciliation belongs to the bound Store lifetime, not to a second
  // consumer-managed subscription. External React subscribers remain independent.
  function currentRead(request: AbortController): boolean {
    return active?.reading === request && !request.signal.aborted && active.visit.current();
  }
  function getRead(): AbortController | null {
    const request = active?.reading;
    return request && currentRead(request) ? request : null;
  }
  async function reload(notice = "") {
    const admitted = active;
    if (!lifecycle.read || !admitted?.visit.current()) return;
    const previous = admitted.reading;
    const request = admitted.visit.request();
    admitted.reading = request;
    previous?.abort();
    // An abort callback can synchronously replace the parent or the read.
    if (!currentRead(request)) return;
    await lifecycle.read.load(admitted.visit, request, notice);
  }
  function publish() {
    if (lifecycle.read) {
      if (!active?.visit.current()) lifecycle.read.conceal();
      else if (!getRead()) void reload();
    }
    lifecycle.changed?.();
    for (const listener of listeners) listener();
  }
  function admitted(source: MerchantWorkspaceAccess) {
    return merchantStoreVisit(source.getSnapshot(), actorId, storeId);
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
    if (binding) throw new Error("STORE_VIEW_ALREADY_BOUND");
    const owned = { source };
    binding = owned;
    let unsubscribe: (() => void) | undefined;
    function reconcile() {
      if (binding !== owned) return;
      const parent = admitted(source);
      if (active && (!parent || active.parentVisit !== parent.visit || active.session !== parent.session)) retire();
      if (binding !== owned) return;
      if (active) {
        const now = admitted(source);
        if (now && active.visit.current() && active.store !== now.store) {
          active.store = now.store;
          publish();
        }
        return;
      }
      const fresh = admitted(source);
      if (!fresh?.session) return;
      const session=fresh.session;
      const requests = new Set<AbortController>();
      const current = () => {const now=admitted(source);return binding === owned && active?.visit === visit && now?.visit === fresh.visit && now?.session === session;};
      const visit: MerchantStoreViewLifetime = Object.freeze({
        revision: ++revision, session,
        current,
        store: () => current() ? admitted(source)?.store ?? null : null,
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
      active = { visit, parentVisit: fresh.visit, session, store: fresh.store, requests, reading: null };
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
    getSnapshot: () => active?.visit.current() ? active.visit : null,
    getServerSnapshot: () => null,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, getRead, currentRead, reload,
  };
}

import { type CommercialAgreementReview, parseCommercialAgreementReview } from "@bthwani/wlt";
import { type MerchantWorkspaceAccess, merchantWorkspaceAdmitted } from "../access/entry-access";

type View = Readonly<{ state: "hidden" | "loading" | "error" } | { state: "ready"; review: CommercialAgreementReview }>;
const hidden: View = Object.freeze({ state: "hidden" });
const timeoutMs = 8000;
type Read = (actorId: string, storeId: string, signal: AbortSignal) => Promise<CommercialAgreementReview>;
type Request = { controller: AbortController; deadline: number; timer: ReturnType<typeof setTimeout> };

export function createCommercialAgreementController(actorId: string, storeId: string, read: Read) {
  let view: View = hidden;
  let binding: { source: MerchantWorkspaceAccess } | null = null;
  let active: Request | null = null;
  const listeners = new Set<() => void>();

  function publish(next: View) {
    view = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function admitted() {
    if (!binding) return false;
    const parent = binding.source.getSnapshot();
    return merchantWorkspaceAdmitted(parent) && parent.session?.actorId === actorId &&
      !!parent.standing?.value.stores.some(store => store.id === storeId);
  }
  // The same parent authority governs both dispatch and snapshot observation.
  // Reading a snapshot is side-effect free, including when expiry precedes a notification.
  function getSnapshot() {
    return view === hidden || !admitted() ? hidden : view;
  }
  function retire(request: Request) {
    active = null;
    clearTimeout(request.timer);
  }
  function conceal() {
    const request = active;
    if (request) retire(request);
    try {
      if (view !== hidden) publish(hidden);
    } finally {
      request?.controller.abort();
    }
  }
  function expired(request: Request) {
    if (active !== request) return;
    const owned = binding;
    const previous = view;
    retire(request);
    request.controller.abort();
    // Abort listeners may synchronously replace the binding or request.
    if (binding === owned && view === previous && !active) {
      publish(admitted() ? { state: "error" } : hidden);
    }
  }

  // An operation must retain its actual generation, authority and elapsed
  // budget at every admission boundary, not only when its timer fires.
  function admit(request: Request) {
    if (active !== request) return false;
    if (!admitted()) {
      conceal();
      return false;
    }
    if (performance.now() >= request.deadline) {
      expired(request);
      return false;
    }
    return true;
  }

  async function load() {
    if (!admitted() || active) return;
    const controller = new AbortController();
    const request: Request = {
      controller, deadline: performance.now() + timeoutMs,
      timer: setTimeout(() => expired(request), timeoutMs),
    };
    active = request;
    try {
      publish({ state: "loading" });
      if (!admit(request)) return;
      const value = await read(actorId, storeId, controller.signal);
      if (!admit(request)) return;
      const review = parseCommercialAgreementReview(value, storeId);
      if (review.proposal) {
        Object.freeze(review.proposal.fulfillmentModes);
        Object.freeze(review.proposal);
      }
      if (!admit(request)) return;
      retire(request);
      publish({ state: "ready", review: Object.freeze(review) });
    } catch {
      if (!admit(request)) return;
      retire(request);
      publish({ state: "error" });
    }
  }

  function bindWorkspace(source: MerchantWorkspaceAccess) {
    if (binding) throw Error("Agreement already mounted");
    const owned = { source };
    binding = owned;
    let unsubscribe: (() => void) | undefined;
    function reconcile() {
      if (binding !== owned) return;
      if (!admitted()) conceal();
      else if (view === hidden && !active) void load();
    }
    function stop() {
      if (binding !== owned) return;
      binding = null;
      try { unsubscribe?.(); } finally { conceal(); }
    }
    try {
      unsubscribe = source.subscribe(reconcile);
      reconcile();
      return stop;
    } catch (error) {
      stop();
      throw error;
    }
  }
  function refresh(expected: View) {
    if (expected !== getSnapshot() || expected === hidden || active) return;
    void load();
  }
  return {
    getSnapshot,
    getServerSnapshot: () => hidden,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, refresh,
  };
}

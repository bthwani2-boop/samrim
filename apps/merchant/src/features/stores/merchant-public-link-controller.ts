import { identitySessionClock } from "@bthwani/identity";
import { type MerchantSession, type MerchantStoreVisit, type MerchantWorkspaceAccess, merchantStoreVisit, sameMerchantStoreVisit } from "../access/entry-access";
import { captureMerchantPublicLinkTarget, type MerchantPublicLinkTarget, merchantPublicUrl } from "./merchant-public-link-proof";

export type SharingAction = "open" | "copy" | "share";
type Scope = MerchantPublicLinkTarget;
type Read = (scope: Scope, signal: AbortSignal, session?: MerchantSession) => Promise<Readonly<{ value: string; expiresAt: number }>>;
type Deliver = (action: SharingAction, link: string, target: string) => Promise<string>;
type View = Readonly<{ foreground: boolean; published: boolean; available: boolean; busy: boolean; notice: string }>;
const hidden: View = Object.freeze({ foreground: false, published: false, available: false, busy: false, notice: "" });

export function createMerchantPublicLinkController(input: Scope, published: boolean, native: boolean, read: Read, deliver: Deliver) {
  const scope = captureMerchantPublicLinkTarget(input);
  const link = merchantPublicUrl(scope);
  const target = scope.offer ? "العرض" : "المتجر";
  let view = hidden;
  let binding: { source: MerchantWorkspaceAccess } | null = null;
  let active: AbortController | null = null;
  let visibleVisit: MerchantStoreVisit | null = null;
  // The platform owns a started handoff; it cannot be recalled on blur.
  // Do not start a second one while that platform request is outstanding.
  let delivery: AbortController | null = null;
  const listeners = new Set<() => void>();
  function publish(next: View) {
    view = next === hidden ? hidden : Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function scopeVisit() {
    return binding ? merchantStoreVisit(binding.source.getSnapshot(), scope.actorId, scope.storeId) : null;
  }
  function current(request: AbortController) {
    const admitted = scopeVisit();
    return active === request && !request.signal.aborted && sameMerchantStoreVisit(visibleVisit, admitted) &&
      published && admitted?.store.published === true;
  }
  function getSnapshot() {
    const admitted = scopeVisit();
    return sameMerchantStoreVisit(visibleVisit, admitted) && view.published === (published && admitted?.store.published === true) ? view : hidden;
  }
  function reconcile() {
    const owned = binding;
    const previous = visibleVisit;
    let admitted = scopeVisit();
    const changed = !sameMerchantStoreVisit(previous, admitted);
    if ((changed || !published || !admitted?.store.published) && active) {
      const request = active;
      active = null;
      request.abort();
      if (binding !== owned) return;
      admitted = scopeVisit();
    }
    if (binding !== owned) return;
    // Replacement visits always get a new view identity; old callbacks
    // cannot act on a coincidentally identical publication state.
    const replaced = !sameMerchantStoreVisit(previous, admitted);
    visibleVisit = replaced ? admitted : previous;
    if (!admitted) {
      if (view !== hidden) publish(hidden);
      return;
    }
    const visible = published && admitted.store.published;
    const next = {
      foreground: true, published: visible, available: visible && link !== null,
      busy: visible && Boolean(active || delivery), notice: !replaced && visible && view.published ? view.notice : "",
    };
    if (replaced || view.foreground !== next.foreground || view.published !== next.published ||
        view.available !== next.available || view.busy !== next.busy || view.notice !== next.notice) publish(next);
  }
  function bindWorkspace(source: MerchantWorkspaceAccess) {
    if (binding) throw Error("Public link already mounted");
    const owned = { source };
    binding = owned;
    let unsubscribe: (() => void) | undefined;
    function update() { if (binding === owned) reconcile(); }
    function stop() {
      if (binding !== owned) return;
      binding = null;
      try { unsubscribe?.(); } finally { reconcile(); }
    }
    try { unsubscribe = source.subscribe(update); reconcile(); return stop; }
    catch (error) { stop(); throw error; }
  }
  async function act(expected: View, action: SharingAction) {
    if (expected !== view || expected !== getSnapshot() || !view.available || !link || active || delivery ||
        !visibleVisit || (action === "share" && !native)) return;
    const session = visibleVisit?.session;
    if (!session) return;
    const request = new AbortController();
    active = request;
    publish({ ...view, busy: true, notice: "" });
    let notice = "";
    try {
      if (!current(request)) return;
      const verified = await read(scope, request.signal, session);
      if (!current(request)) return;
      if (verified.value !== link || !Number.isSafeInteger(verified.expiresAt) || verified.expiresAt <= identitySessionClock(session)()) {
        throw Error("Unproved public link");
      }
      delivery = request;
      notice = await deliver(action, verified.value, target);
    } catch {
      notice = `تعذّر تأكيد إتاحة ${target} للعامة وصلاحية حسابك لدى DSH.`;
    } finally {
      const belongs = current(request);
      if (active === request) active = null;
      if (delivery === request) delivery = null;
      if (belongs) publish({ ...view, busy: false, notice });
      else reconcile();
    }
  }
  return {
    getSnapshot, getServerSnapshot: () => hidden,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, act,
  };
}

import { type MerchantSession, type MerchantWorkspaceAccess, merchantWorkspaceAdmitted } from "../access/entry-access";
import { merchantPublicUrl, type verifyMerchantPublicLink } from "./merchant-public-link-proof";

export type SharingAction = "open" | "copy" | "share";
type Scope = Parameters<typeof verifyMerchantPublicLink>[0];
type Read = (scope: Scope, signal: AbortSignal, session?: MerchantSession) => Promise<string>;
type Deliver = (action: SharingAction, link: string, target: string) => Promise<string>;
type View = Readonly<{ foreground: boolean; published: boolean; available: boolean; busy: boolean; notice: string }>;
const hidden: View = Object.freeze({ foreground: false, published: false, available: false, busy: false, notice: "" });

export function createMerchantPublicLinkController(input: Scope, published: boolean, native: boolean, read: Read, deliver: Deliver) {
  const scope = Object.freeze({ ...input, ...(input.offer ? { offer: Object.freeze({ ...input.offer }) } : {}) });
  const link = merchantPublicUrl(scope);
  const target = scope.offer ? "العرض" : "المتجر";
  let view = hidden;
  let binding: { source: MerchantWorkspaceAccess } | null = null;
  let active: AbortController | null = null;
  // The platform owns a started handoff; it cannot be recalled on blur.
  // Do not start a second one while that platform request is outstanding.
  let delivery: AbortController | null = null;
  const listeners = new Set<() => void>();
  function publish(next: View) {
    view = next === hidden ? hidden : Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function admission(): "hidden" | "unpublished" | "published" {
    if (!binding) return "hidden";
    const parent = binding.source.getSnapshot();
    if (!merchantWorkspaceAdmitted(parent) || parent.session?.actorId !== scope.actorId) return "hidden";
    const store = parent.standing?.value.stores.find(item => item.id === scope.storeId);
    return !store ? "hidden" : published && store.published ? "published" : "unpublished";
  }
  function current(request: AbortController) {
    return active === request && !request.signal.aborted && admission() === "published";
  }
  function reconcile() {
    if (admission() !== "published" && active) {
      const request = active;
      active = null;
      request.abort();
    }
    const admitted = admission();
    if (admitted === "hidden") {
      if (view !== hidden) publish(hidden);
      return;
    }
    const visible = admitted === "published";
    const next = {
      foreground: true, published: visible, available: visible && link !== null,
      busy: visible && Boolean(active || delivery), notice: visible && view.published ? view.notice : "",
    };
    if (view.foreground !== next.foreground || view.published !== next.published ||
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
    if (expected !== view || !view.available || !link || active || delivery ||
        admission() !== "published" || (action === "share" && !native)) return;
    const session = binding?.source.getSnapshot().session;
    if (!session) return;
    const request = new AbortController();
    active = request;
    publish({ ...view, busy: true, notice: "" });
    let notice = "";
    try {
      if (!current(request)) return;
      const verified = await read(scope, request.signal, session);
      if (!current(request) || binding?.source.getSnapshot().session?.familyId !== session.familyId) return;
      if (verified !== link) throw Error("Unexpected public link");
      delivery = request;
      notice = await deliver(action, verified, target);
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
    getSnapshot: () => view, getServerSnapshot: () => hidden,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, act,
  };
}

import { identitySessionClock } from "@bthwani/identity";
import type { MerchantSession, MerchantWorkspaceAccess } from "../access/entry-access";
import { createMerchantStoreViewLifetime, type MerchantStoreViewLifetime } from "../access/store-view-lifetime";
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
  const lifetime = createMerchantStoreViewLifetime(scope.actorId, scope.storeId);
  let active: AbortController | null = null;
  let visibleVisit: MerchantStoreViewLifetime | null = null;
  // The platform owns a started handoff; it cannot be recalled on blur.
  // Do not start a second one while that platform request is outstanding.
  let delivery: AbortController | null = null;
  const listeners = new Set<() => void>();
  function publish(next: View) {
    view = next === hidden ? hidden : Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function isPublished(visit: MerchantStoreViewLifetime | null) {
    return published && visit?.store()?.published === true;
  }
  function current(request: AbortController) {
    return active === request && !request.signal.aborted && visibleVisit?.current() === true &&
      isPublished(visibleVisit);
  }
  function getSnapshot() {
    const admitted = lifetime.getSnapshot();
    return admitted !== null && visibleVisit === admitted && view.published === isPublished(admitted) ? view : hidden;
  }
  function reconcile() {
    let admitted = lifetime.getSnapshot();
    if ((visibleVisit !== admitted || !isPublished(admitted)) && active) {
      const request = active;
      active = null;
      request.abort();
      admitted = lifetime.getSnapshot();
    }
    const replaced = visibleVisit !== admitted;
    visibleVisit = admitted;
    if (!admitted) {
      if (view !== hidden) publish(hidden);
      return;
    }
    const visible = isPublished(admitted);
    const next = {
      foreground: true, published: visible, available: visible && link !== null,
      busy: visible && Boolean(active || delivery), notice: !replaced && visible && view.published ? view.notice : "",
    };
    if (replaced || view.foreground !== next.foreground || view.published !== next.published ||
        view.available !== next.available || view.busy !== next.busy || view.notice !== next.notice) publish(next);
  }
  function bindWorkspace(source: MerchantWorkspaceAccess) {
    const unsubscribe = lifetime.subscribe(reconcile);
    try {
      const stop = lifetime.bindWorkspace(source);
      return () => { try { stop(); } finally { unsubscribe(); } };
    } catch (error) { unsubscribe(); throw error; }
  }
  async function act(expected: View, action: SharingAction) {
    if (expected !== view || expected !== getSnapshot() || !view.available || !link || active || delivery ||
        !visibleVisit || (action === "share" && !native)) return;
    const session = visibleVisit?.session;
    if (!session) return;
    const request = visibleVisit.request();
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
      request.abort();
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

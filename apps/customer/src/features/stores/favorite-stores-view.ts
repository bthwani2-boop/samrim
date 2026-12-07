import type { FavoriteStorePage, FavoriteStoreState, PublicStore } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { createPrivatePresentationScope, type PrivatePresentationScope } from "../access/private-presentation-scope.ts";

type Detail = Readonly<{ kind: "detail"; actor: string; storeId: string; favorite: boolean; expiresAt: number }>;
type Page = Readonly<{ kind: "list"; actor: string; items: readonly PublicStore[]; next?: string | undefined; expiresAt: number }>;
export type FavoriteStoreView = Detail | Page;
export type FavoriteStoresViewState = Readonly<{ view: FavoriteStoreView | null; message: string; busy: boolean }>;
type Receipt<T> = Readonly<{ value: T; expiresAt: number }>;
type Readers = {
  storeId: string | undefined;
  active: () => boolean;
  readDetail: (signal: AbortSignal, id: string) => Promise<Receipt<FavoriteStoreState>>;
  readPage: (signal: AbortSignal, actor?: string, after?: string) => Promise<Receipt<FavoriteStorePage>>;
  readPublic: (ids: readonly string[], signal: AbortSignal) => Promise<PublicStore[]>;
  verify: (signal: AbortSignal, actor: string) => Promise<{ actorId: string; sessionExpiresAt: string }>;
  write: (signal: AbortSignal, actor: string, id: string, favorite: boolean) => Promise<Receipt<FavoriteStoreState>>;
};
type Scope = {
  controller: AbortController;
  action?: AbortController | undefined;
  lease: PrivatePresentationScope;
  poll?: ReturnType<typeof setInterval> | undefined;
  checking: boolean;
};

export const emptyFavoriteStoresView: FavoriteStoresViewState = { view: null, message: "", busy: false };

// The favorite presentation owns one foreground entry at a time. Transport
// retains Identity/DSH admission and deadlines; no private fact is cached here.
export function createFavoriteStoresView(readers: Readers, publish: (state: FavoriteStoresViewState) => void) {
  let state = emptyFavoriteStoresView;
  let scope: Scope | undefined;
  let stopped = false;
  const lifetime = createPrivatePresentationScope(readers.active, open);

  function update(next: FavoriteStoresViewState) {
    state = next;
    publish(next);
  }
  function current(entry: Scope): boolean {
    return !stopped && scope === entry && !entry.controller.signal.aborted && readers.active();
  }
  function isCurrent(view: FavoriteStoreView | null): view is FavoriteStoreView {
    return scope !== undefined && current(scope) && scope.lease.isCurrent() && view !== null && state.view === view;
  }
  function hide(message = "") {
    scope = undefined;
    lifetime.hide();
    update(message ? { ...emptyFavoriteStoresView, message } : emptyFavoriteStoresView);
  }
  function fail(entry: Scope, message: string) {
    if (current(entry)) hide(message);
  }
  function admit(entry: Scope, signal: AbortSignal, expiresAt?: number) {
    signal.throwIfAborted();
    if (!current(entry) || !entry.lease.isCurrent() ||
        (expiresAt !== undefined && (!Number.isFinite(expiresAt) || !entry.lease.admitExpiry(expiresAt))))
      throw new Error("FAVORITE_SCOPE_INVALID");
  }
  function show(entry: Scope, view: FavoriteStoreView) {
    admit(entry, entry.controller.signal, view.expiresAt);
    update({ ...state, view, message: "" });
  }
  async function readList(entry: Scope, signal: AbortSignal, actor?: string, after?: string): Promise<Page> {
    admit(entry, signal);
    const receipt = await readers.readPage(signal, actor, after);
    admit(entry, signal, receipt.expiresAt);
    if (actor !== undefined && receipt.value.actorId !== actor) throw new Error("FAVORITE_SCOPE_INVALID");
    const items = await readers.readPublic(receipt.value.storeIds, signal);
    admit(entry, signal, receipt.expiresAt);
    const verified = await readers.verify(signal, receipt.value.actorId);
    admit(entry, signal, receipt.expiresAt);
    const verifiedExpiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
    if (verifiedExpiry === null) throw new Error("FAVORITE_SCOPE_INVALID");
    const expiresAt = Math.min(receipt.expiresAt, verifiedExpiry);
    if (verified.actorId !== receipt.value.actorId) throw new Error("FAVORITE_SCOPE_INVALID");
    admit(entry, signal, expiresAt);
    return { kind: "list", actor: receipt.value.actorId, items, next: receipt.value.nextCursor, expiresAt };
  }
  async function revalidate(entry: Scope) {
    const view = state.view;
    if (!current(entry) || !view) return;
    if (!entry.lease.isCurrent()) { refresh(); return; }
    if (entry.checking || entry.action) return;
    entry.checking = true;
    try {
      admit(entry, entry.controller.signal, view.expiresAt);
      const verified = await readers.verify(entry.controller.signal, view.actor);
      admit(entry, entry.controller.signal);
      const latest = state.view;
      const expiresAt = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
      if (!latest || latest.actor !== verified.actorId || expiresAt === null) {
        throw new Error("FAVORITE_SCOPE_INVALID");
      }
      admit(entry, entry.controller.signal, expiresAt);
      // A periodic read can shorten, never extend, already admitted proof.
      if (expiresAt < latest.expiresAt) show(entry, { ...latest, expiresAt });
    } catch {
      fail(entry, "تغيّرت الجلسة؛ أعد التحقق من المفضلة.");
    } finally {
      entry.checking = false;
    }
  }
  function open(lease: PrivatePresentationScope) {
    const entry: Scope = { controller: new AbortController(), checking: false, lease };
    scope = entry;
    update(emptyFavoriteStoresView);
    void (async () => {
      try {
        const signal = entry.controller.signal;
        admit(entry, signal);
        const storeId = readers.storeId;
        if (storeId === undefined) {
          show(entry, await readList(entry, signal));
        } else {
          const result = await readers.readDetail(signal, storeId);
          if (result.value.storeId !== storeId) throw new Error("FAVORITE_SCOPE_INVALID");
          show(entry, { kind: "detail", actor: result.value.actorId, storeId, favorite: result.value.favorite, expiresAt: result.expiresAt });
        }
        if (current(entry) && lease.isCurrent()) entry.poll = setInterval(() => { void revalidate(entry); }, 15000);
      } catch {
        fail(entry, "سجّل الدخول أو أعد المحاولة للتحقق من المفضلة.");
      }
    })();
    return () => {
      clearInterval(entry.poll);
      entry.controller.abort();
      entry.action?.abort();
      if (scope === entry) {
        scope = undefined;
        update(emptyFavoriteStoresView);
      }
    };
  }
  function sync() {
    if (stopped) return;
    if (!readers.active()) { hide(); return; }
    lifetime.sync();
  }
  function refresh() {
    if (stopped) return;
    hide();
    sync();
  }
  async function action(
    original: FavoriteStoreView, message: string,
    run: (entry: Scope, signal: AbortSignal) => Promise<(currentView: FavoriteStoreView) => FavoriteStoreView>,
  ) {
    const entry = scope;
    if (!entry || !isCurrent(original) || entry.action) return;
    const controller = new AbortController();
    entry.action = controller;
    update({ ...state, busy: true, message: "" });
    try {
      if (!isCurrent(original)) {
        fail(entry, "تغيّرت الجلسة؛ أعد التحقق من المفضلة.");
        return;
      }
      admit(entry, controller.signal, original.expiresAt);
      const reconcile = await run(entry, controller.signal);
      if (!current(entry) || entry.action !== controller || controller.signal.aborted) return;
      admit(entry, controller.signal, original.expiresAt);
      const latest = state.view;
      if (!latest || latest.actor !== original.actor || latest.kind !== original.kind) {
        throw new Error("FAVORITE_VIEW_EXPIRED");
      }
      show(entry, reconcile(latest));
    } catch {
      if (!controller.signal.aborted) fail(entry, message);
    } finally {
      if (current(entry) && entry.action === controller) {
        entry.action = undefined;
        update({ ...state, busy: false });
      }
    }
  }
  async function change(view: FavoriteStoreView, id: string, favorite: boolean) {
    if (view.kind === "detail" ? view.storeId !== readers.storeId || id !== view.storeId || favorite === view.favorite :
      readers.storeId !== undefined || favorite || !view.items.some(item => item.id === id)) return;
    await action(view, "لم تتأكد نتيجة التغيير. أعد قراءة المفضلة قبل تعديل جديد.", async (_entry, signal) => {
      const result = await readers.write(signal, view.actor, id, favorite);
      if (result.value.actorId !== view.actor || result.value.storeId !== id || result.value.favorite !== favorite ||
        !Number.isFinite(result.expiresAt)) throw new Error("FAVORITE_RECEIPT_UNCONFIRMED");
      return latest => {
        const expiresAt = Math.min(latest.expiresAt, result.expiresAt);
        return latest.kind === "detail" ? { ...latest, favorite, expiresAt } :
          { ...latest, items: latest.items.filter(item => item.id !== id), expiresAt };
      };
    });
  }
  async function more(view: FavoriteStoreView) {
    if (view.kind !== "list" || !view.next) return;
    await action(view, "تعذّر قراءة المفضلة. أعد المحاولة.", async (entry, signal) => {
      const next = await readList(entry, signal, view.actor, view.next);
      return latest => {
        if (latest.kind !== "list" || latest.next !== view.next ||
          next.items.some(item => latest.items.some(previous => previous.id === item.id)) ||
          next.next === view.next) throw new Error("FAVORITE_PAGE_INVALID");
        return { ...latest, items: [...latest.items, ...next.items], next: next.next,
          expiresAt: Math.min(latest.expiresAt, next.expiresAt) };
      };
    });
  }
  return {
    sync, refresh, isCurrent, change, more,
    hide: () => hide(),
    stop() { if (!stopped) { stopped = true; hide(); lifetime.dispose(); } },
  };
}

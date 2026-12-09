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
type Operation = Readonly<{ kind: "read" | "verify" | "action"; signal: AbortSignal }>;
type Visit = {
  lease: PrivatePresentationScope;
  controller: AbortController;
  read?: Operation | undefined;
  verify?: Operation | undefined;
  action?: Operation | undefined;
  actionController?: AbortController | undefined;
  poll?: ReturnType<typeof setInterval> | undefined;
};

export const emptyFavoriteStoresView: FavoriteStoresViewState = Object.freeze({ view: null, message: "", busy: false });
const invalid = () => new Error("FAVORITE_SCOPE_INVALID");

// The shared private presentation owner admits foreground and evidence time.
// This projection owns the exact visit and each in-flight observation or
// action. Withdrawal precedes cancellation, and retired work cannot publish,
// conceal, dispatch for, or release the authority of a successor.
export function createFavoriteStoresView(readers: Readers, publish: (state: FavoriteStoresViewState) => void) {
  let state = emptyFavoriteStoresView;
  let entry: Visit | undefined;
  let generation: object = {};
  let stopped = false;
  const lifetime = createPrivatePresentationScope(readers.active, open);

  function update(next: FavoriteStoresViewState) {
    state = Object.freeze(next);
    publish(state);
  }
  function foreground(expected = generation): boolean {
    if (stopped || generation !== expected) return false;
    let active = false;
    try { active = readers.active(); } catch { /* Unknown foreground cannot admit private evidence. */ }
    return active && !stopped && generation === expected;
  }
  function current(visit: Visit): boolean {
    return entry === visit && foreground(visit) && entry === visit && !visit.controller.signal.aborted;
  }
  function owns(visit: Visit, operation: Operation): boolean {
    return visit[operation.kind] === operation && current(visit) &&
      visit[operation.kind] === operation && !operation.signal.aborted;
  }
  function isCurrent(view: FavoriteStoreView | null): view is FavoriteStoreView {
    const visit = entry;
    return view !== null && state.view === view && visit !== undefined && current(visit) &&
      visit.lease.isCurrent() && entry === visit && state.view === view;
  }
  function close(visit: Visit) {
    const poll = visit.poll;
    const action = visit.actionController;
    visit.read = undefined;
    visit.verify = undefined;
    visit.action = undefined;
    visit.actionController = undefined;
    visit.poll = undefined;
    try { clearInterval(poll); }
    finally {
      try { visit.controller.abort(); }
      finally { action?.abort(); }
    }
  }
  function hide(message = "") {
    const previous = entry;
    const token = {};
    generation = token;
    entry = undefined;
    state = message ? Object.freeze({ ...emptyFavoriteStoresView, message }) : emptyFavoriteStoresView;
    try { lifetime.hide(); }
    finally {
      try { if (previous) close(previous); }
      finally { if (generation === token) publish(state); }
    }
  }
  function fail(visit: Visit, operation: Operation, message: string) {
    if (owns(visit, operation)) hide(message);
  }
  function check(visit: Visit, operation: Operation) {
    if (!owns(visit, operation) || !visit.lease.isCurrent() || !owns(visit, operation)) throw invalid();
  }
  function admit(visit: Visit, operation: Operation, expiresAt: number) {
    check(visit, operation);
    if (!Number.isFinite(expiresAt) || !visit.lease.admitExpiry(expiresAt)) throw invalid();
    check(visit, operation);
  }
  function begin(visit: Visit, kind: Operation["kind"], signal = visit.controller.signal): Operation {
    const operation = { kind, signal };
    visit[kind] = operation;
    return operation;
  }
  function release(visit: Visit, operation: Operation) {
    visit[operation.kind] = undefined;
    if (operation.kind === "action") visit.actionController = undefined;
  }
  function settle(visit: Visit, operation: Operation, view: FavoriteStoreView) {
    admit(visit, operation, view.expiresAt);
    release(visit, operation);
    update({ view: Object.freeze(view), message: "", busy: visit.action !== undefined });
  }
  async function readList(visit: Visit, operation: Operation, actor?: string, after?: string): Promise<Page> {
    check(visit, operation);
    const { signal } = operation;
    const receipt = await readers.readPage(signal, actor, after);
    admit(visit, operation, receipt.expiresAt);
    if (actor !== undefined && receipt.value.actorId !== actor) throw invalid();
    const items = await readers.readPublic(receipt.value.storeIds, signal);
    check(visit, operation);
    const verified = await readers.verify(signal, receipt.value.actorId);
    check(visit, operation);
    const verifiedExpiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
    if (verifiedExpiry === null || verified.actorId !== receipt.value.actorId) throw invalid();
    const expiresAt = Math.min(receipt.expiresAt, verifiedExpiry);
    admit(visit, operation, expiresAt);
    return { kind: "list", actor: receipt.value.actorId, items, next: receipt.value.nextCursor, expiresAt };
  }
  async function revalidate(visit: Visit) {
    const previous = state.view;
    if (!current(visit) || !previous || visit.verify || visit.action || visit.read) return;
    if (!isCurrent(previous)) {
      if (current(visit)) refresh();
      return;
    }
    if (entry !== visit || visit.verify || visit.action || visit.read) return;
    const operation = begin(visit, "verify");
    try {
      check(visit, operation);
      const verified = await readers.verify(operation.signal, previous.actor);
      check(visit, operation);
      const latest = state.view;
      const expiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
      if (!latest || latest.actor !== previous.actor || latest.actor !== verified.actorId || expiry === null) throw invalid();
      const expiresAt = Math.min(latest.expiresAt, expiry);
      if (expiresAt < latest.expiresAt) settle(visit, operation, { ...latest, expiresAt });
      else {
        admit(visit, operation, expiresAt);
        release(visit, operation);
      }
    } catch {
      fail(visit, operation, "تغيّرت الجلسة؛ أعد التحقق من المفضلة.");
    }
  }
  function open(lease: PrivatePresentationScope) {
    const visit: Visit = { controller: new AbortController(), lease };
    generation = visit;
    entry = visit;
    const operation = begin(visit, "read");
    update(emptyFavoriteStoresView);
    void (async () => {
      try {
        check(visit, operation);
        const storeId = readers.storeId;
        let view: FavoriteStoreView;
        if (storeId === undefined) view = await readList(visit, operation);
        else {
          const result = await readers.readDetail(operation.signal, storeId);
          check(visit, operation);
          if (result.value.storeId !== storeId) throw invalid();
          view = { kind: "detail", actor: result.value.actorId, storeId, favorite: result.value.favorite, expiresAt: result.expiresAt };
        }
        settle(visit, operation, view);
        if (current(visit) && lease.isCurrent() && entry === visit) {
          const timer = setInterval(() => { void revalidate(visit); }, 15000);
          if (entry === visit && generation === visit && !stopped) visit.poll = timer;
          else clearInterval(timer);
        }
      } catch {
        fail(visit, operation, "سجّل الدخول أو أعد المحاولة للتحقق من المفضلة.");
      }
    })();
    return () => {
      try {
        if (entry === visit) {
          generation = {};
          entry = undefined;
          update(emptyFavoriteStoresView);
        }
      } finally { close(visit); }
    };
  }
  function sync() {
    const expected = generation;
    if (stopped) return;
    const active = foreground(expected);
    if (generation !== expected || stopped) return;
    if (!active) hide();
    else lifetime.sync();
  }
  function refresh() {
    if (stopped) return;
    hide();
    sync();
  }
  async function action(
    original: FavoriteStoreView, message: string,
    run: (visit: Visit, operation: Operation) => Promise<(currentView: FavoriteStoreView) => FavoriteStoreView>,
  ) {
    const visit = entry;
    if (!visit || !isCurrent(original) || entry !== visit || visit.action || visit.read) return;
    const controller = new AbortController();
    visit.actionController = controller;
    const operation = begin(visit, "action", controller.signal);
    update({ ...state, busy: true, message: "" });
    try {
      if (!isCurrent(original) || state.view !== original) throw invalid();
      check(visit, operation);
      const reconcile = await run(visit, operation);
      check(visit, operation);
      const latest = state.view;
      if (!latest || latest.actor !== original.actor || latest.kind !== original.kind) throw invalid();
      settle(visit, operation, reconcile(latest));
    } catch {
      fail(visit, operation, message);
    }
  }
  async function change(view: FavoriteStoreView, id: string, favorite: boolean) {
    if (view.kind === "detail" ? view.storeId !== readers.storeId || id !== view.storeId || favorite === view.favorite :
      readers.storeId !== undefined || favorite || !view.items.some(item => item.id === id)) return;
    await action(view, "لم تتأكد نتيجة التغيير. أعد قراءة المفضلة قبل تعديل جديد.", async (visit, operation) => {
      const result = await readers.write(operation.signal, view.actor, id, favorite);
      check(visit, operation);
      if (result.value.actorId !== view.actor || result.value.storeId !== id || result.value.favorite !== favorite ||
        !Number.isFinite(result.expiresAt)) throw invalid();
      return latest => {
        const expiresAt = Math.min(latest.expiresAt, result.expiresAt);
        return latest.kind === "detail" ? { ...latest, favorite, expiresAt } :
          { ...latest, items: latest.items.filter(item => item.id !== id), expiresAt };
      };
    });
  }
  async function more(view: FavoriteStoreView) {
    if (view.kind !== "list" || !view.next) return;
    await action(view, "تعذّر قراءة المفضلة. أعد المحاولة.", async (visit, operation) => {
      const next = await readList(visit, operation, view.actor, view.next);
      return latest => {
        if (latest.kind !== "list" || latest.next !== view.next ||
          next.items.some(item => latest.items.some(previous => previous.id === item.id)) ||
          next.next === view.next) throw invalid();
        return { ...latest, items: [...latest.items, ...next.items], next: next.next,
          expiresAt: Math.min(latest.expiresAt, next.expiresAt) };
      };
    });
  }
  return {
    sync, refresh, isCurrent, change, more,
    hide: () => hide(),
    stop() {
      if (!stopped) {
        stopped = true;
        try { hide(); }
        finally { lifetime.dispose(); }
      }
    },
  };
}

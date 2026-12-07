import { DshPublicError, isOrderId, type MerchantOrderDirectory, type OrderPreparation } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";
import { identitySessionClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { type MerchantSession, type MerchantStoreVisit, type MerchantWorkspaceAccess, merchantStoreVisit, sameMerchantStoreVisit } from "../access/entry-access.ts";

type DirectoryPage = Readonly<{ kind: "list"; after?: string; previous?: DirectoryPage }>;
type Target = DirectoryPage | Readonly<{ kind: "detail"; orderId: string; returnTo: DirectoryPage }>;
export type OrderContent = { kind: "list"; page: MerchantOrderDirectory } | { kind: "detail"; preparation: OrderPreparation };
export type MerchantOrderRead = (target: Target, signal: AbortSignal, session: MerchantSession) => Promise<OrderContent>;
type View = { kind: "hidden" | "loading" } | { kind: "unavailable"; target: Target; notFound?: true } |
  { kind: "ready"; target: Target; content: OrderContent };
const hidden: View = Object.freeze({ kind: "hidden" });
const budgetMs = 20_000;

// Presentation only: Identity and DSH remain responsible for session and Store authorization.
export function createMerchantOrders(actorId: string, storeId: string, read: MerchantOrderRead) {
  let binding: { source: MerchantWorkspaceAccess } | undefined;
  let visit: MerchantStoreVisit | null = null;
  let view: View = hidden;
  let validUntil = 0;
  let evidenceNow: (() => number) | undefined;
  let generation = 0;
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  function scope() {
    const current = binding ? merchantStoreVisit(binding.source.getSnapshot(), actorId, storeId) : null;
    return current ? { ...current, expiry: identitySessionExpiryMilliseconds(current.session.sessionExpiresAt) ?? 0, now: identitySessionClock(current.session) } : null;
  }
  function publish(next: View) {
    view = next;
    for (const notify of listeners) notify();
  }
  function retire() {
    const retired = ++generation;
    const previous = request;
    request = undefined;
    clearTimeout(timer);
    timer = undefined;
    validUntil = 0;
    evidenceNow = undefined;
    previous?.abort();
    return generation === retired;
  }
  function current() {
    const owner = scope();
    return owner && sameMerchantStoreVisit(visit, owner) ? owner : undefined;
  }
  function getSnapshot(): View {
    const owner = current();
    return owner && (view.kind !== "ready" || evidenceNow !== undefined && Math.min(owner.expiry, validUntil) > evidenceNow()) ? view : hidden;
  }
  function armExpiry(expiry: number, now: () => number) {
    clearTimeout(timer);
    validUntil = expiry;
    evidenceNow = now;
    function elapsed() {
      if (evidenceNow !== now || validUntil !== expiry) return;
      const remaining = expiry - now();
      if (remaining > 0) {
        timer = setTimeout(elapsed, Math.min(2_147_483_647, Math.ceil(remaining)));
        return;
      }
      if (retire()) publish(hidden);
    }
    timer = setTimeout(elapsed, Math.min(2_147_483_647, Math.max(0, Math.ceil(expiry - now()))));
  }
  function load(target: Target) {
    const owner = current();
    if (!owner) return;
    if (!retire() || !sameMerchantStoreVisit(owner, current() ?? null)) return;
    const controller = new AbortController();
    request = controller;
    const deadline = createHttpDeadline(budgetMs);
    const now = owner.now;
    const active = () => request === controller && !controller.signal.aborted && current();
    timer = setTimeout(() => {
      if (request !== controller) return;
      if (retire()) publish(current() ? { kind: "unavailable", target } : hidden);
    }, Math.ceil(deadline.remaining()));
    publish({ kind: "loading" });
    void (async () => {
      try {
        if (!active()) return;
        if (deadline.remaining() <= 0) throw new Error("ORDER_READ_EXPIRED");
        const content = await read(target, controller.signal, owner.session);
        const latest = active();
        if (!latest) return;
        const expiry = Math.min(owner.expiry, latest.expiry);
        if (deadline.remaining() <= 0 || expiry <= now()) throw new Error("ORDER_READ_EXPIRED");
        if (target.kind === "list") {
          if (content.kind !== "list" || content.page.actorId !== actorId || content.page.storeId !== storeId ||
            content.page.orders.some(order => order.storeId !== storeId)) throw new Error("ORDER_SCOPE_CHANGED");
        } else if (content.kind !== "detail" || content.preparation.storeId !== storeId ||
          content.preparation.orderId !== target.orderId) throw new Error("ORDER_SCOPE_CHANGED");
        if (!retire() || !sameMerchantStoreVisit(owner, current() ?? null)) return;
        armExpiry(expiry, now);
        publish({ kind: "ready", target, content });
      } catch (error) {
        if (request !== controller) return;
        const latest = active();
        const notFound = latest && deadline.remaining() > 0 && Math.min(owner.expiry, latest.expiry) > now() &&
          target.kind === "detail" && error instanceof DshPublicError && error.status === 404 && error.code === "NOT_FOUND";
        if (retire()) publish(current() ? { kind: "unavailable", target, ...(notFound ? { notFound: true } : {}) } : hidden);
      }
    })();
  }
  function reconcile() {
    const owner = scope();
    if (owner ? !sameMerchantStoreVisit(visit, owner) : visit !== null) {
      visit = owner;
      if (!retire()) return;
      publish(hidden);
      if (owner && sameMerchantStoreVisit(owner, current() ?? null) && !request) load({ kind: "list" });
    } else if (owner && view.kind === "ready" && owner.expiry < validUntil && evidenceNow) {
      armExpiry(owner.expiry, evidenceNow);
    }
  }
  function openDetail(expected: View, orderId: string, fromDirectoryRow: boolean) {
    if (getSnapshot() !== expected || expected.kind !== "ready" || expected.target.kind !== "list" ||
      expected.content.kind !== "list" || !isOrderId(orderId)) return;
    if (fromDirectoryRow && !expected.content.page.orders.some(order => order.orderId === orderId)) return;
    load({ kind: "detail", orderId, returnTo: expected.target });
  }
  return {
    getSnapshot,
    getServerSnapshot: () => hidden,
    subscribe(notify: () => void) { listeners.add(notify); return () => { listeners.delete(notify); }; },
    bindWorkspace(access: MerchantWorkspaceAccess) {
      if (binding) throw new Error("ORDER_WORKSPACE_ALREADY_BOUND");
      const owned = { source: access };
      binding = owned;
      let unsubscribe: (() => void) | undefined;
      function stop() {
        if (binding !== owned) return;
        binding = undefined;
        visit = null;
        try { unsubscribe?.(); } finally { if (retire()) publish(hidden); }
      }
      try {
        unsubscribe = access.subscribe(reconcile);
        reconcile();
        return stop;
      } catch (error) {
        stop();
        throw error;
      }
    },
    refresh() {
      const snapshot = getSnapshot();
      load(snapshot.kind === "ready" || snapshot.kind === "unavailable" ? snapshot.target : { kind: "list" });
    },
    next(expected: View) {
      if (getSnapshot() !== expected || expected.kind !== "ready" || expected.target.kind !== "list" || expected.content.kind !== "list") return;
      const after = expected.content.page.nextCursor;
      if (after) load({ kind: "list", after, previous: expected.target });
    },
    previous(expected: View) {
      if (getSnapshot() !== expected || (expected.kind !== "ready" && expected.kind !== "unavailable") ||
        expected.target.kind !== "list" || !expected.target.previous) return;
      load(expected.target.previous);
    },
    open(expected: View, orderId: string) {
      openDetail(expected, orderId, true);
    },
    lookup(expected: View, orderId: string) {
      openDetail(expected, orderId, false);
    },
    back(expected: View) {
      if (getSnapshot() !== expected || (expected.kind !== "ready" && expected.kind !== "unavailable") ||
        expected.target.kind !== "detail") return;
      load(expected.target.returnTo);
    },
  };
}

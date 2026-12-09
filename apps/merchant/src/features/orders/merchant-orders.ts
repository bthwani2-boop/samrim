import { DshPublicError, isOrderId, type MerchantOrderDirectory, type OrderPreparation, orderDirectoryEntryPrecedes } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";
import { identitySessionClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { type MerchantSession, type MerchantStoreVisit, type MerchantWorkspaceAccess, merchantStoreVisit, sameMerchantStoreVisit } from "../access/entry-access.ts";

type DirectoryEntry = MerchantOrderDirectory["orders"][number];
type DirectoryPage = Readonly<{ kind: "list"; after?: DirectoryEntry; previous?: DirectoryPage }>;
type Target = DirectoryPage | Readonly<{ kind: "detail"; orderId: string; returnTo: DirectoryPage }>;
export type OrderContent = { kind: "list"; page: MerchantOrderDirectory } | { kind: "detail"; preparation: OrderPreparation };
export type MerchantOrderRead = (target: Target, signal: AbortSignal, session: MerchantSession) => Promise<Readonly<{ value: OrderContent; expiresAt: number }>>;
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
    return owner && ((view.kind !== "ready" && !(view.kind === "unavailable" && view.notFound)) || evidenceNow !== undefined && Math.min(owner.expiry, validUntil) > evidenceNow()) ? view : hidden;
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

    // One read owns one generation, receipt and original budget. Retirement
    // may synchronously change the workspace or advance either clock.
    const settle = (outcome: { kind: "receipt"; content: OrderContent; expiresAt: number } |
      { kind: "missing"; expiresAt: number } | { kind: "failure" }) => {
      if (request !== controller) return;
      const before = current();
      const bound = Math.min(owner.expiry, before?.expiry ?? 0,
        outcome.kind === "failure" ? Infinity : outcome.expiresAt);
      const eligible = !controller.signal.aborted && before !== undefined &&
        sameMerchantStoreVisit(owner, before) && deadline.remaining() > 0 && bound > now();
      if (!retire()) return;
      const after = current();
      if (!after || !sameMerchantStoreVisit(owner, after)) {
        publish(hidden);
        return;
      }
      const expiry = Math.min(bound, after.expiry);
      const admitted = eligible && deadline.remaining() > 0 && expiry > now();
      if (admitted && outcome.kind === "receipt") {
        armExpiry(expiry, now);
        publish({ kind: "ready", target, content: outcome.content });
      } else {
        const notFound = admitted && outcome.kind === "missing";
        if (notFound) armExpiry(expiry, now);
        publish({ kind: "unavailable", target, ...(notFound ? { notFound: true } : {}) });
      }
    };

    timer = setTimeout(() => {
      settle({ kind: "failure" });
    }, Math.ceil(deadline.remaining()));
    publish({ kind: "loading" });
    void (async () => {
      if (request !== controller) return;
      let outcome: Parameters<typeof settle>[0];
      try {
        const latest = current();
        if (controller.signal.aborted || !latest || !sameMerchantStoreVisit(owner, latest) ||
          deadline.remaining() <= 0 || Math.min(owner.expiry, latest.expiry) <= now()) throw new Error("ORDER_READ_EXPIRED");
        const receipt = await read(target, controller.signal, owner.session);
        if (!Number.isSafeInteger(receipt.expiresAt)) throw new Error("ORDER_RECEIPT_INVALID");
        const content = receipt.value;
        if (target.kind === "list") {
          if (content.kind !== "list" || content.page.actorId !== actorId || content.page.storeId !== storeId ||
            content.page.orders.some(order => order.storeId !== storeId)) throw new Error("ORDER_SCOPE_CHANGED");
          const { orders, nextCursor } = content.page;
          const first = orders[0];
          const boundary = target.after;
          // DSH owns the immutable confirmation ordering. Preserve the exact
          // originating row for continuation, retry and detail return.
          if ((nextCursor !== undefined && orders.at(-1)?.orderId !== nextCursor) ||
            (boundary && ((first && !orderDirectoryEntryPrecedes(boundary, first)) ||
              orders.some(row => row.orderId === boundary.orderId)))) throw new Error("ORDER_PAGE_INVALID");
        } else if (content.kind !== "detail" || content.preparation.storeId !== storeId ||
          content.preparation.orderId !== target.orderId) throw new Error("ORDER_SCOPE_CHANGED");
        outcome = { kind: "receipt", content, expiresAt: receipt.expiresAt };
      } catch (error) {
        const missingUntil = target.kind === "detail" && error instanceof DshPublicError &&
          error.status === 404 && error.code === "NOT_FOUND" && Number.isSafeInteger(error.settledExpiresAt)
          ? error.settledExpiresAt : undefined;
        outcome = missingUntil === undefined ? { kind: "failure" } : { kind: "missing", expiresAt: missingUntil };
      }
      settle(outcome);
    })();
  }
  function reconcile() {
    const owner = scope();
    if (owner ? !sameMerchantStoreVisit(visit, owner) : visit !== null) {
      visit = owner;
      if (!retire()) return;
      publish(hidden);
      if (owner && sameMerchantStoreVisit(owner, current() ?? null) && !request) load({ kind: "list" });
    } else if (owner && (view.kind === "ready" || (view.kind === "unavailable" && view.notFound)) && owner.expiry < validUntil && evidenceNow) {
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
      const { orders, nextCursor } = expected.content.page;
      const after = orders.at(-1);
      if (after && nextCursor === after.orderId) {
        load(Object.freeze({ kind: "list", after: Object.freeze({ ...after }), previous: expected.target }));
      }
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

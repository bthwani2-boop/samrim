import { type CustomerOrderDirectory, DshPublicError, isOrderId, isPublicId, type OrderPreparation, orderDirectoryEntryPrecedes } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds, isIdentityPermissionDenied, isIdentitySessionContextLost } from "@bthwani/identity";
import { createPrivatePresentationScope, type PrivatePresentationScope } from "../access/private-presentation-scope.ts";

export type OrderTarget = { kind: "list" } | { kind: "detail"; storeId: string; orderId: string };
/** Route selectors are untrusted; DSH owns both identifier domains. */
export function readOrderDetailTarget(orderId: unknown, storeId: unknown): OrderTarget | null {
  return isOrderId(orderId) && isPublicId(storeId) ? { kind: "detail", storeId, orderId } : null;
}

type Content = { kind: "list"; page: CustomerOrderDirectory } | { kind: "detail"; preparation: OrderPreparation };
export type OrderReceipt = { value: { actorId: string; familyId?: string; content: Content }; expiresAt: number };
type Ready = Readonly<{ kind: "ready"; actorId: string; familyId?: string; content: Content; expiresAt: number; busy: boolean }>;
type OrderFailure = Readonly<{ kind: "session-required" | "denied" | "unavailable" }>;
type Unready = OrderFailure | Readonly<{ kind: "loading" | "hidden" }>;
export type OrderView = Ready | Unready;
export const hiddenOrderView = Object.freeze({ kind: "hidden" } as const);

// Project only admitted denial semantics into presentation. No failed view
// retains actor, family, cursor, order content or owner error details.
function refusedOrderView(error: unknown): OrderFailure {
  if (isIdentitySessionContextLost(error) ||
      (error instanceof DshPublicError && error.status === 401 && error.code === "UNAUTHORIZED")) {
    return { kind: "session-required" };
  }
  if (isIdentityPermissionDenied(error) ||
      (error instanceof DshPublicError && error.status === 403 && error.code === "FORBIDDEN")) {
    return { kind: "denied" };
  }
  return { kind: "unavailable" };
}
type Readers = {
  target: OrderTarget;
  active: () => boolean;
  read: (target: OrderTarget, signal: AbortSignal, actor?: string, after?: string, familyId?: string) => Promise<OrderReceipt>;
  verify: (signal: AbortSignal, actor: string, familyId?: string) => Promise<{ actorId: string; familyId?: string; sessionExpiresAt: string }>;
};
type Work = { kind: "read" | "verify"; controller: AbortController };
type Entry = { scope: PrivatePresentationScope; work?: Work | undefined; poll?: ReturnType<typeof setInterval> | undefined };
const cursor = (view: Ready) => view.content.kind === "list" ? view.content.page.nextCursor : undefined;

// One canonical presentation owner admits foreground and evidence lifetime.
// Order projection owns only the target, page sequence and deferred continuation.
export function createOrderView(readers: Readers, publish: (state: OrderView) => void) {
  let state: OrderView = hiddenOrderView;
  let stopped = false;
  let entry: Entry | undefined;
  const lifetime = createPrivatePresentationScope(readers.active, open, {
    onExpired: () => update({ kind: "unavailable" }),
  });

  function update(next: OrderView) {
    state = next;
    publish(next);
  }
  function close(visit: Entry) {
    const previous = visit.work;
    visit.work = undefined;
    clearInterval(visit.poll);
    previous?.controller.abort();
  }
  function hide(next: Unready = hiddenOrderView) {
    const previous = entry;
    entry = undefined;
    if (previous) close(previous);
    lifetime.hide();
    update(next);
  }
  function owns(visit: Entry, operation: Work) {
    return !stopped && entry === visit && readers.active() && visit.work === operation && !operation.controller.signal.aborted;
  }
  function ready(expected: OrderView): expected is Ready {
    return !stopped && entry?.scope.isCurrent() === true && expected === state && expected.kind === "ready";
  }
  function check(visit: Entry) {
    if (!visit.scope.isCurrent()) throw new Error("ORDER_SCOPE_INVALID");
  }
  function admit(visit: Entry, expiresAt: number) {
    check(visit);
    if (!Number.isFinite(expiresAt) || !visit.scope.admitExpiry(expiresAt)) throw new Error("ORDER_SCOPE_INVALID");
    check(visit);
  }
  function start(visit: Entry, kind: Work["kind"]): Work {
    const operation: Work = { kind, controller: new AbortController() };
    visit.work = operation;
    return operation;
  }
  function load(visit: Entry, previous?: Ready) {
    if (entry !== visit || stopped || !readers.active() || visit.work) return;
    const after = previous ? cursor(previous) : undefined;
    if (previous && (!ready(previous) || previous.busy || !after)) return;
    const operation = start(visit, "read");
    update(previous ? { ...previous, busy: true } : { kind: "loading" });
    void (async () => {
      try {
        if (!owns(visit, operation)) return;
        check(visit);
        const receipt = await readers.read(readers.target, operation.controller.signal, previous?.actorId, after, previous?.familyId);
        if (!owns(visit, operation)) return;
        check(visit);
        const { actorId, familyId, content } = receipt.value;
        const expiresAt = Math.min(receipt.expiresAt, previous?.expiresAt ?? Infinity);
        if (!Number.isFinite(receipt.expiresAt) || (previous && (previous.actorId !== actorId || previous.familyId !== familyId)) ||
            content.kind !== readers.target.kind ||
            (content.kind === "list" && content.page.actorId !== actorId) ||
            (content.kind === "detail" && (readers.target.kind !== "detail" ||
              content.preparation.orderId !== readers.target.orderId ||
              content.preparation.storeId !== readers.target.storeId))) throw new Error("ORDER_SCOPE_INVALID");
        let combined = content;
        if (previous?.content.kind === "list" && content.kind === "list") {
          const prior = previous.content.page;
          const next = content.page;
          const boundary = prior.orders.at(-1);
          const first = next.orders[0];
          const seen = new Set(prior.orders.map(row => row.orderId));
          if (!boundary || boundary.orderId !== after || (first && !orderDirectoryEntryPrecedes(boundary, first)) ||
              next.nextCursor === after || next.orders.some(row => seen.has(row.orderId))) throw new Error("ORDER_PAGE_INVALID");
          combined = { kind: "list", page: { ...next, orders: [...prior.orders, ...next.orders] } };
        }
        admit(visit, expiresAt);
        if (!owns(visit, operation)) return;
        visit.work = undefined;
        update({ kind: "ready", actorId, ...(familyId === undefined ? {} : { familyId }), content: combined, expiresAt, busy: false });
      } catch (error) {
        if (owns(visit, operation)) hide(refusedOrderView(error));
      }
    })();
  }

  async function revalidate(visit: Entry) {
    const previous = state;
    if (!ready(previous) || entry !== visit || visit.work) return;
    const operation = start(visit, "verify");
    try {
      const verified = await readers.verify(operation.controller.signal, previous.actorId, previous.familyId);
      if (!owns(visit, operation)) return;
      check(visit);
      const verifiedExpiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
      if (verifiedExpiry === null || verified.actorId !== previous.actorId || verified.familyId !== previous.familyId) throw new Error("ORDER_SCOPE_INVALID");
      const expiresAt = Math.min(previous.expiresAt, verifiedExpiry);
      admit(visit, expiresAt);
      if (!owns(visit, operation)) return;
      // One queued continuation may follow successful verification, never a
      // failed check, expired entry or superseded generation.
      const continuePage = state.kind === "ready" && state.busy;
      visit.work = undefined;
      if (continuePage || expiresAt < previous.expiresAt) {
        const next = { ...previous, expiresAt, busy: false };
        update(next);
        if (continuePage) load(visit, next);
      }
    } catch (error) {
      if (owns(visit, operation)) hide(refusedOrderView(error));
    }
  }

  function open(scope: PrivatePresentationScope) {
    const visit: Entry = { scope };
    entry = visit;
    visit.poll = setInterval(() => { void revalidate(visit); }, 15000);
    load(visit);
    return () => {
      close(visit);
      if (entry === visit) {
        entry = undefined;
        update(hiddenOrderView);
      }
    };
  }
  function sync() {
    if (stopped) return;
    if (!readers.active()) hide();
    else if (state.kind === "hidden") lifetime.sync();
  }
  function refresh() {
    if (!stopped && readers.active()) { hide(); sync(); }
  }
  return {
    visible(expected: OrderView): OrderView {
      if (stopped || !readers.active() || expected !== state) return hiddenOrderView;
      return expected.kind === "ready" && !ready(expected) ? hiddenOrderView : expected;
    },
    sync,
    refresh,
    canOpen(expected: OrderView, orderId: string, storeId: string) {
      return ready(expected) && expected.content.kind === "list" &&
        expected.content.page.orders.some(row => row.orderId === orderId && row.storeId === storeId);
    },
    more(expected: OrderView) {
      const visit = entry;
      if (!visit || !ready(expected) || expected.busy || !cursor(expected)) return;
      if (visit.work?.kind === "verify") update({ ...expected, busy: true });
      else load(visit, expected);
    },
    hide: () => hide(),
    stop() {
      if (!stopped) {
        stopped = true;
        hide();
        lifetime.dispose();
      }
    },
  };
}

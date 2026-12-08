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

// The shared presentation owner admits foreground and evidence time.
// This projection owns its exact visit, operation and continuation. Retire
// authority before cancellation; no retired callback can conceal a successor.
export function createOrderView(readers: Readers, publish: (state: OrderView) => void) {
  let state: OrderView = hiddenOrderView;
  let stopped = false;
  let generation: object = {};
  let entry: Entry | undefined;
  const lifetime = createPrivatePresentationScope(readers.active, open, {
    onExpired: () => { if (!stopped && !entry) update({ kind: "unavailable" }); },
  });

  function update(next: OrderView) {
    state = Object.freeze(next);
    publish(state);
  }
  function foreground(expected = generation) {
    if (stopped || expected !== generation) return false;
    const active = readers.active();
    return active && !stopped && expected === generation;
  }
  function current(visit: Entry) {
    return entry === visit && foreground(visit) && entry === visit;
  }
  function close(visit: Entry) {
    const previous = visit.work;
    const poll = visit.poll;
    visit.work = undefined;
    visit.poll = undefined;
    try { clearInterval(poll); }
    finally { previous?.controller.abort(); }
  }
  function hide(next: Unready = hiddenOrderView) {
    const previous = entry;
    const token = {};
    generation = token;
    entry = undefined;
    // Withdraw the authoritative projection before releasing the shared
    // lease, whose cleanup and abort observers can synchronously reenter.
    state = Object.freeze(next);
    try { lifetime.hide(); }
    finally {
      try { if (previous) close(previous); }
      finally { if (generation === token) publish(state); }
    }
  }
  function owns(visit: Entry, operation: Work) {
    return visit.work === operation && current(visit) &&
      visit.work === operation && !operation.controller.signal.aborted;
  }
  function ready(expected: OrderView): expected is Ready {
    const visit = entry;
    return expected === state && expected.kind === "ready" && visit !== undefined &&
      current(visit) && visit.scope.isCurrent() && entry === visit && expected === state;
  }
  function check(visit: Entry, operation: Work) {
    if (!owns(visit, operation) || !visit.scope.isCurrent() || !owns(visit, operation))
      throw new Error("ORDER_SCOPE_INVALID");
  }
  function admit(visit: Entry, operation: Work, expiresAt: number) {
    check(visit, operation);
    if (!Number.isFinite(expiresAt) || !visit.scope.admitExpiry(expiresAt)) throw new Error("ORDER_SCOPE_INVALID");
    check(visit, operation);
  }
  function start(visit: Entry, kind: Work["kind"]): Work {
    const operation: Work = { kind, controller: new AbortController() };
    visit.work = operation;
    return operation;
  }
  function settle(visit: Entry, operation: Work, next: OrderView) {
    check(visit, operation);
    visit.work = undefined;
    update(next);
  }
  function load(visit: Entry, previous?: Ready) {
    if (!current(visit) || visit.work) return;
    const after = previous ? cursor(previous) : undefined;
    if (previous && (!ready(previous) || previous.busy || !after)) return;
    if (entry !== visit || visit.work) return;
    const operation = start(visit, "read");
    update(previous ? { ...previous, busy: true } : { kind: "loading" });
    void (async () => {
      try {
        check(visit, operation);
        const receipt = await readers.read(readers.target, operation.controller.signal, previous?.actorId, after, previous?.familyId);
        check(visit, operation);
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
        admit(visit, operation, expiresAt);
        settle(visit, operation, { kind: "ready", actorId, ...(familyId === undefined ? {} : { familyId }), content: combined, expiresAt, busy: false });
      } catch (error) {
        if (owns(visit, operation)) hide(refusedOrderView(error));
      }
    })();
  }

  async function revalidate(visit: Entry) {
    const previous = state;
    if (!current(visit) || visit.work || !ready(previous) || entry !== visit || visit.work) return;
    const operation = start(visit, "verify");
    try {
      check(visit, operation);
      const verified = await readers.verify(operation.controller.signal, previous.actorId, previous.familyId);
      check(visit, operation);
      const verifiedExpiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
      if (verifiedExpiry === null || verified.actorId !== previous.actorId || verified.familyId !== previous.familyId) throw new Error("ORDER_SCOPE_INVALID");
      const expiresAt = Math.min(previous.expiresAt, verifiedExpiry);
      admit(visit, operation, expiresAt);
      const continuePage = state.kind === "ready" && state.busy;
      if (continuePage || expiresAt < previous.expiresAt) {
        const next = { ...previous, expiresAt, busy: false };
        settle(visit, operation, next);
        if (continuePage && entry === visit && state === next) load(visit, next);
      } else if (owns(visit, operation)) visit.work = undefined;
    } catch (error) {
      if (owns(visit, operation)) hide(refusedOrderView(error));
    }
  }

  function open(scope: PrivatePresentationScope) {
    const visit: Entry = { scope };
    generation = visit;
    entry = visit;
    const timer = setInterval(() => { void revalidate(visit); }, 15000);
    if (entry === visit && generation === visit && !stopped) {
      visit.poll = timer;
      load(visit);
    } else clearInterval(timer);
    return () => {
      try {
        if (entry === visit) {
          generation = {};
          entry = undefined;
          update(hiddenOrderView);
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
    else if (state.kind === "hidden") lifetime.sync();
  }
  function refresh() {
    const expected = generation;
    if (foreground(expected)) {
      hide();
      sync();
    }
  }
  return {
    visible(expected: OrderView): OrderView {
      if (expected !== state || !foreground() || expected !== state) return hiddenOrderView;
      return expected.kind === "ready" && !ready(expected) ? hiddenOrderView : expected;
    },
    sync,
    refresh,
    canOpen(expected: OrderView, orderId: string, storeId: string) {
      return ready(expected) && expected.content.kind === "list" &&
        expected.content.page.orders.some(row => row.orderId === orderId && row.storeId === storeId) && ready(expected);
    },
    more(expected: OrderView) {
      const visit = entry;
      if (!visit || !ready(expected) || entry !== visit || expected.busy || !cursor(expected)) return;
      if (visit.work?.kind === "verify") update({ ...expected, busy: true });
      else load(visit, expected);
    },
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

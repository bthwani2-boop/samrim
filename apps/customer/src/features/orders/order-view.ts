import { type CustomerOrderDirectory, isOrderId, isPublicId, type OrderPreparation, orderDirectoryEntryPrecedes } from "@bthwani/dsh";
import { createIdentityExpiryClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";

export type OrderTarget = { kind: "list" } | { kind: "detail"; storeId: string; orderId: string };
/** Route selectors are untrusted; DSH owns both identifier domains. */
export function readOrderDetailTarget(orderId: unknown, storeId: unknown): OrderTarget | null {
  return isOrderId(orderId) && isPublicId(storeId) ? { kind: "detail", storeId, orderId } : null;
}

type Content = { kind: "list"; page: CustomerOrderDirectory } | { kind: "detail"; preparation: OrderPreparation };
export type OrderReceipt = { value: { actorId: string; familyId?: string; content: Content }; expiresAt: number };
type Ready = Readonly<{ kind: "ready"; actorId: string; familyId?: string; content: Content; expiresAt: number; busy: boolean }>;

export type OrderView = Ready | { kind: "loading" | "unavailable" | "hidden" };
export const hiddenOrderView: OrderView = Object.freeze({ kind: "hidden" });
type Readers = {
  target: OrderTarget;
  active: () => boolean;
  read: (target: OrderTarget, signal: AbortSignal, actor?: string, after?: string, familyId?: string) => Promise<OrderReceipt>;
  verify: (signal: AbortSignal, actor: string, familyId?: string) => Promise<{ actorId: string; familyId?: string; sessionExpiresAt: string }>;
};
type Work = { kind: "read" | "verify"; controller: AbortController };

const cursor = (view: Ready) => view.content.kind === "list" ? view.content.page.nextCursor : undefined;

// Only transient presentation belongs here. Owner reads verify Identity and
// DSH scope independently; a periodic session check cannot grant a new read.
export function createOrderView(readers: Readers, publish: (state: OrderView) => void) {
  const expiryNow = createIdentityExpiryClock();
  const live = (at: number) => Number.isFinite(at) && at > expiryNow();
  let state = hiddenOrderView;
  let stopped = false;
  let work: Work | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  function update(next: OrderView) {
    state = next;
    publish(next);
  }
  function hide(next: OrderView = hiddenOrderView) {
    generation++;
    const previous = work;
    work = undefined;
    clearTimeout(expiry);
    expiry = undefined;
    try { update(next); } finally { previous?.controller.abort(); }
  }
  function current(operation: Work) {
    return !stopped && readers.active() && work === operation && !operation.controller.signal.aborted;
  }
  function ready(expected: OrderView): expected is Ready {
    return !stopped && readers.active() && expected === state && expected.kind === "ready" && live(expected.expiresAt);
  }
  function show(next: Ready) {
    clearTimeout(expiry);
    const mine = ++generation;
    function expire() {
      if (generation !== mine || stopped) return;
      if (!live(next.expiresAt)) hide({ kind: "unavailable" });
      else expiry = setTimeout(expire, Math.min(2147483647, next.expiresAt - expiryNow()));
    }
    expiry = setTimeout(expire, Math.min(2147483647, Math.max(0, next.expiresAt - expiryNow())));
    update(next);
  }
  function start(kind: Work["kind"]): Work {
    const operation: Work = { kind, controller: new AbortController() };
    work = operation;
    return operation;
  }

  function load(previous?: Ready) {
    if (stopped || !readers.active() || work) return;
    const after = previous ? cursor(previous) : undefined;
    if (previous && (!ready(previous) || previous.busy || !after)) return;
    const operation = start("read");
    update(previous ? { ...previous, busy: true } : { kind: "loading" });
    void (async () => {
      try {
        if (!current(operation)) return;
        if (previous && !live(previous.expiresAt)) { hide({ kind: "unavailable" }); return; }
        const receipt = await readers.read(readers.target, operation.controller.signal, previous?.actorId, after, previous?.familyId);
        if (!current(operation)) return;
        const { actorId, familyId, content } = receipt.value;
        const expiresAt = Math.min(receipt.expiresAt, previous?.expiresAt ?? Infinity);
        if (!live(expiresAt) || (previous && (previous.actorId !== actorId || previous.familyId !== familyId)) ||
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
        work = undefined;
        show({ kind: "ready", actorId, ...(familyId === undefined ? {} : { familyId }), content: combined, expiresAt, busy: false });
      } catch {
        if (current(operation)) hide({ kind: "unavailable" });
      }
    })();
  }

  async function revalidate() {
    const previous = state;
    if (!ready(previous) || work) return;
    const operation = start("verify");
    try {
      const verified = await readers.verify(operation.controller.signal, previous.actorId, previous.familyId);
      if (!current(operation)) return;
      const verifiedExpiry = identitySessionExpiryMilliseconds(verified.sessionExpiresAt);
      if (verifiedExpiry === null) throw new Error("ORDER_SCOPE_INVALID");
      const expiresAt = Math.min(previous.expiresAt, verifiedExpiry);
      if (verified.actorId !== previous.actorId || verified.familyId !== previous.familyId || !live(expiresAt)) throw new Error("ORDER_SCOPE_INVALID");
      // During verification, busy means exactly one continuation was requested.
      // No request escapes a failed check, expiry, refresh or retired scope.
      const continuePage = state.kind === "ready" && state.busy;
      work = undefined;
      if (continuePage || expiresAt < previous.expiresAt) {
        const next = { ...previous, expiresAt, busy: false };
        show(next);
        if (continuePage) load(next);
      }
    } catch {
      if (current(operation)) hide({ kind: "unavailable" });
    }
  }

  const poll = setInterval(() => { void revalidate(); }, 15000);
  return {
    visible(expected: OrderView): OrderView {
      if (stopped || !readers.active() || expected !== state) return hiddenOrderView;
      return expected.kind === "ready" && !live(expected.expiresAt) ? hiddenOrderView : expected;
    },
    sync() {
      if (!readers.active()) hide();
      else if (state.kind === "hidden") load();
    },
    refresh() { if (!stopped && readers.active()) { hide(); load(); } },
    canOpen(expected: OrderView, orderId: string, storeId: string) {
      return ready(expected) && expected.content.kind === "list" &&
        expected.content.page.orders.some(row => row.orderId === orderId && row.storeId === storeId);
    },
    more(expected: OrderView) {
      if (!ready(expected) || expected.busy || !cursor(expected)) return;
      if (work?.kind === "verify") update({ ...expected, busy: true });
      else load(expected);
    },
    hide: () => hide(),
    stop() { if (!stopped) { stopped = true; clearInterval(poll); hide(); } },
  };
}

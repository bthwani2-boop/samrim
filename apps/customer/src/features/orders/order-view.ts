import { type CustomerOrderDirectory, type OrderPreparation, orderDirectoryEntryPrecedes } from "@bthwani/dsh";

export type OrderTarget = { kind: "list" } | { kind: "detail"; storeId: string; orderId: string };
type Content = { kind: "list"; page: CustomerOrderDirectory } | { kind: "detail"; preparation: OrderPreparation };
export type OrderReceipt = { value: { actorId: string; content: Content }; expiresAt: number };
type Ready = Readonly<{ kind: "ready"; actorId: string; content: Content; expiresAt: number; busy: boolean }>;
export type OrderView = Ready | { kind: "loading" | "unavailable" | "hidden" };
export const hiddenOrderView: OrderView = Object.freeze({ kind: "hidden" });
type Readers = {
  target: OrderTarget;
  active: () => boolean;
  read: (target: OrderTarget, signal: AbortSignal, actor?: string, after?: string) => Promise<OrderReceipt>;
  verify: (signal: AbortSignal, actor: string) => Promise<{ actorId: string; sessionExpiresAt: string }>;
};

const live = (at: number) => Number.isFinite(at) && at > Date.now();

// This controller owns only the transient display of confirmed DSH facts.
// Identity/DSH retain all session, Order and Store admission.
export function createOrderView(readers: Readers, publish: (state: OrderView) => void) {
  let state = hiddenOrderView;
  let stopped = false;
  let work: AbortController | undefined;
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
    try { update(next); } finally { previous?.abort(); }
  }
  function current(controller: AbortController) {
    return !stopped && readers.active() && work === controller && !controller.signal.aborted;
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
      else expiry = setTimeout(expire, Math.min(2147483647, next.expiresAt - Date.now()));
    }
    expiry = setTimeout(expire, Math.min(2147483647, Math.max(0, next.expiresAt - Date.now())));
    update(next);
  }
  function load(previous?: Ready) {
    if (stopped || !readers.active() || work) return;
    const after = previous?.content.kind === "list" ? previous.content.page.nextCursor : undefined;
    if (previous && (!ready(previous) || previous.busy || !after)) return;
    const controller = new AbortController();
    work = controller;
    if (previous) update({ ...previous, busy: true });
    else update({ kind: "loading" });
    void (async () => {
      try {
        if (!current(controller)) return;
        if (previous && !live(previous.expiresAt)) { hide({ kind: "unavailable" }); return; }
        const receipt = await readers.read(readers.target, controller.signal, previous?.actorId, after);
        if (!current(controller)) return;
        const { actorId, content } = receipt.value;
        const expiresAt = Math.min(receipt.expiresAt, previous?.expiresAt ?? Infinity);
        if (!live(expiresAt) || (previous && previous.actorId !== actorId) ||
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
        show({ kind: "ready", actorId, content: combined, expiresAt, busy: false });
      } catch {
        if (current(controller)) hide({ kind: "unavailable" });
      }
    })();
  }
  async function revalidate() {
    const previous = state;
    if (!ready(previous) || work) return;
    const controller = new AbortController();
    work = controller;
    try {
      const verified = await readers.verify(controller.signal, previous.actorId);
      if (!current(controller)) return;
      const expiresAt = Math.min(previous.expiresAt, Date.parse(verified.sessionExpiresAt));
      if (verified.actorId !== previous.actorId || !live(expiresAt)) throw new Error("ORDER_SCOPE_INVALID");
      work = undefined;
      if (expiresAt < previous.expiresAt) show({ ...previous, expiresAt });
    } catch {
      if (current(controller)) hide({ kind: "unavailable" });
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
    more(expected: OrderView) { if (ready(expected)) load(expected); },
    hide: () => hide(),
    stop() { if (!stopped) { stopped = true; clearInterval(poll); hide(); } },
  };
}

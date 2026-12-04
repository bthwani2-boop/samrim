export type InboxItem<K extends string> = Readonly<{ id: string; kind: K; occurredAt: string; read: boolean }>;
export type InboxPage<K extends string> = Readonly<{
  actorId: string; items: readonly InboxItem<K>[]; unreadCount: number; nextCursor?: string;
}>;
type Receipt = Readonly<{ actorId: string; id: string; read: true }>;
type Verified<T> = Readonly<{ value: T; expiresAt: number }>;
type View<K extends string> = Readonly<{ page: InboxPage<K>; expiresAt: number; after?: string | undefined }>;
export type InboxState<K extends string> = Readonly<{ view: View<K> | null; busy: boolean; message: string }>;
type Owner<K extends string> = Readonly<{
  active: () => boolean;
  actorId?: string;
  read: (signal: AbortSignal, expected?: string, after?: string) => Promise<Verified<InboxPage<K>>>;
  acknowledge: (signal: AbortSignal, expected: string, id: string) => Promise<Verified<Receipt>>;
}>;
type Entry = {
  controller: AbortController;
  deadline: number;
  phase: "pending" | "visible";
  timer?: ReturnType<typeof setTimeout>;
};
export const emptyNotificationInbox = { view: null, busy: false, message: "" } as const;
const ownerReadDeadlineMs = 20000;
const live = (expiresAt: number) => Number.isFinite(expiresAt) && expiresAt > Date.now();

// Presentation-only lifecycle. The application owns authentication and the
// service owns all notification records and acknowledgement effects.
export function createNotificationInbox<K extends string>(owner: Owner<K>, publish: (state: InboxState<K>) => void) {
  let state: InboxState<K> = emptyNotificationInbox;
  let entry: Entry | undefined;
  let stopped = false;
  // A focused inbox is one recipient scope. Backgrounding, a failed read or
  // an uncertain acknowledgement withdraws the view, not its identity.
  // Only a new route lifecycle may admit a different recipient.
  let recipient = owner.actorId;

  function update(next: InboxState<K>) {
    state = next;
    publish(next);
  }
  function retire(previous: Entry | undefined) {
    if (!previous) return;
    clearTimeout(previous.timer);
    previous.controller.abort();
  }
  function hide(message = "") {
    const previous = entry;
    entry = undefined;
    retire(previous);
    // Abort listeners may synchronously establish another scope.
    if (!entry) update({ ...emptyNotificationInbox, message });
  }
  function current(scope: Entry) {
    return entry === scope && !stopped && !scope.controller.signal.aborted && owner.active();
  }
  function isCurrent(view: View<K> | null): view is View<K> {
    return entry?.phase === "visible" && current(entry) && view !== null &&
      state.view === view && view.page.actorId === recipient && live(view.expiresAt);
  }

  async function load(after?: string, id?: string) {
    if (stopped || !owner.active()) return;
    const expected = recipient;
    const duration = id ? 2 * ownerReadDeadlineMs : ownerReadDeadlineMs;
    const scope: Entry = {
      controller: new AbortController(),
      deadline: performance.now() + duration,
      phase: "pending",
    };
    const previous = entry;
    entry = scope;
    retire(previous);
    const signal = scope.controller.signal;
    const failure = id
      ? "لم تتأكد نتيجة تحديد الإشعار كمقروء. أعد قراءة الإشعارات قبل المحاولة."
      : "تعذّر التحقق من الإشعارات. أعد القراءة بعد التحقق من حسابك.";

    function admitPending() {
      if (!current(scope) || scope.phase !== "pending") return false;
      // Elapsed time is authoritative even before the timer callback runs.
      if (performance.now() < scope.deadline) return true;
      hide(failure);
      return false;
    }

    try {
      if (!admitPending()) return;
      scope.timer = setTimeout(() => {
        if (current(scope) && scope.phase === "pending") hide(failure);
      }, Math.max(0, scope.deadline - performance.now()));
      update({ ...emptyNotificationInbox, busy: true });
      // Publishing can synchronously retire the scope. Never dispatch from it.
      if (!admitPending()) return;

      let receiptExpiry = Number.POSITIVE_INFINITY;
      if (id) {
        if (!expected) throw new Error("INVALID_RECEIPT");
        const receipt = await owner.acknowledge(signal, expected, id);
        if (!admitPending()) return;
        if (receipt.value.actorId !== expected || receipt.value.id !== id ||
            receipt.value.read !== true || !live(receipt.expiresAt)) throw new Error("INVALID_RECEIPT");
        receiptExpiry = receipt.expiresAt;
      }
      const result = await owner.read(signal, expected, after);
      if (!admitPending()) return;
      const expiresAt = Math.min(receiptExpiry, result.expiresAt);
      const actor = result.value.actorId;
      if (!live(expiresAt) || typeof actor !== "string" || actor.length === 0 ||
          (expected !== undefined && actor !== expected)) throw new Error("INVALID_RECEIPT");
      recipient = actor;

      // Transfer the single timer from operation cancellation to receipt renewal
      // before publishing, so synchronous retirement always clears the timer.
      clearTimeout(scope.timer);
      scope.phase = "visible";
      scope.timer = setTimeout(() => {
        if (current(scope)) void load(after);
      }, Math.min(15000, Math.max(0, expiresAt - Date.now())));
      update({ view: { page: result.value, expiresAt, after }, busy: false, message: "" });
    } catch {
      if (current(scope)) hide(failure);
    }
  }
  return {
    isCurrent,
    sync() { if (!owner.active()) hide(); else if (!entry && !stopped) void load(); },
    refresh() { if (!state.busy) return load(); },
    more(view: View<K>) { if (isCurrent(view) && view.page.nextCursor) return load(view.page.nextCursor); },
    latest(view: View<K>) { if (isCurrent(view)) return load(); },
    mark(view: View<K>, id: string) {
      if (isCurrent(view) && view.page.items.some(item => item.id === id && !item.read)) {
        return load(view.after, id);
      }
    },
    hide: () => hide(),
    stop() { if (!stopped) { stopped = true; hide(); } },
  };
}

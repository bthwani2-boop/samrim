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
type Entry = { controller: AbortController; timer?: ReturnType<typeof setTimeout> };
export const emptyNotificationInbox = { view: null, busy: false, message: "" } as const;
const ownerReadDeadlineMs = 20000;
const live = (expiresAt: number) => Number.isFinite(expiresAt) && expiresAt > Date.now();

// Presentation-only lifecycle. The application owns authentication and the
// service owns all notification records and acknowledgement effects.
export function createNotificationInbox<K extends string>(owner: Owner<K>, publish: (state: InboxState<K>) => void) {
  let state: InboxState<K> = emptyNotificationInbox;
  let entry: Entry | undefined;
  let stopped = false;
  function update(next: InboxState<K>) { state = next; publish(next); }
  function cancel() {
    const previous = entry;
    entry = undefined;
    if (previous) {
      clearTimeout(previous.timer);
      previous.controller.abort();
    }
  }
  function hide(message = "") {
    cancel();
    update({ ...emptyNotificationInbox, message });
  }
  const current = (scope: Entry) => !stopped && owner.active() && entry === scope && !scope.controller.signal.aborted;
  function isCurrent(view: View<K> | null): view is View<K> {
    return entry !== undefined && current(entry) && view !== null && state.view === view && live(view.expiresAt);
  }
  async function load(expected = owner.actorId, after?: string, id?: string) {
    if (stopped || !owner.active()) return;
    cancel();
    const scope: Entry = { controller: new AbortController() };
    entry = scope;
    const signal = scope.controller.signal;
    const failure = id
      ? "لم تتأكد نتيجة تحديد الإشعار كمقروء. أعد قراءة الإشعارات قبل المحاولة."
      : "تعذّر التحقق من الإشعارات. أعد القراءة بعد التحقق من حسابك.";
    update({ ...emptyNotificationInbox, busy: true });
    // A native operation ignoring cancellation cannot retain private data or
    // leave the view indefinitely busy.
    scope.timer = setTimeout(() => { if (current(scope)) hide(failure); }, id ? 2 * ownerReadDeadlineMs : ownerReadDeadlineMs);
    try {
      let receiptExpiry = Number.POSITIVE_INFINITY;
      if (id) {
        if (!expected) throw new Error("INVALID_RECEIPT");
        const receipt = await owner.acknowledge(signal, expected, id);
        if (!current(scope)) return;
        if (receipt.value.actorId !== expected || receipt.value.id !== id ||
            receipt.value.read !== true || !live(receipt.expiresAt)) throw new Error("INVALID_RECEIPT");
        receiptExpiry = receipt.expiresAt;
      }
      const result = await owner.read(signal, expected, after);
      if (!current(scope)) return;
      const expiresAt = Math.min(receiptExpiry, result.expiresAt);
      if (!live(expiresAt) || (expected !== undefined && result.value.actorId !== expected)) throw new Error("INVALID_RECEIPT");
      clearTimeout(scope.timer);
      update({ view: { page: result.value, expiresAt, after }, busy: false, message: "" });
      scope.timer = setTimeout(() => {
        if (current(scope)) void load(result.value.actorId, after);
      }, Math.min(15000, Math.max(0, expiresAt - Date.now())));
    } catch {
      if (current(scope)) hide(failure);
    }
  }
  return {
    isCurrent,
    sync() { if (!owner.active()) hide(); else if (!entry && !stopped) void load(); },
    refresh() { if (!state.busy) return load(); },
    more(view: View<K>) { if (isCurrent(view) && view.page.nextCursor) return load(view.page.actorId, view.page.nextCursor); },
    latest(view: View<K>) { if (isCurrent(view)) return load(view.page.actorId); },
    mark(view: View<K>, id: string) {
      if (isCurrent(view) && view.page.items.some(item => item.id === id && !item.read)) {
        return load(view.page.actorId, view.after, id);
      }
    },
    hide: () => hide(),
    stop() { if (!stopped) { stopped = true; hide(); } },
  };
}

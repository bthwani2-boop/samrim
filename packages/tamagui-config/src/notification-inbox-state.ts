import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";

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
  // The initiating owner supplies the canonical, nondecreasing evidence clock.
  expiryNow: () => number;
  actorId?: string;
  read: (signal: AbortSignal, expected?: string, after?: string) => Promise<Verified<InboxPage<K>>>;
  acknowledge: (signal: AbortSignal, expected: string, id: string) => Promise<Verified<Receipt>>;
}>;
type Intent = Readonly<{ kind: "read"; after?: string | undefined }> |
  Readonly<{ kind: "acknowledge"; id: string; after?: string | undefined }>;
type Entry = {
  controller: AbortController;
  deadline: HttpDeadline;
  phase: "pending" | "visible";
  timer?: ReturnType<typeof setTimeout>;
};
type Confirmation = Readonly<{ actorId: string; id: string; after?: string | undefined }>;
export const emptyNotificationInbox = { view: null, busy: false, message: "" } as const;
const ownerReadDeadlineMs = 20000;
const readFailure = "تعذّر التحقق من الإشعارات. أعد القراءة بعد التحقق من حسابك.";
const unknownAcknowledgement = "لم تتأكد نتيجة تحديد الإشعار كمقروء. أعد قراءة الإشعارات قبل المحاولة.";
const inconsistentReadback = "تأكد إقرار القراءة، ولم يتأكد اتساق أحدث حالة الإشعارات. أعد القراءة.";

// One recipient-scoped presentation lifecycle. Only DSH writes notification
// facts. A confirmed receipt constrains its outstanding readback, not a local
// inbox or a second acknowledgement engine.
export function createNotificationInbox<K extends string>(owner: Owner<K>, publish: (state: InboxState<K>) => void) {
  let state: InboxState<K> = emptyNotificationInbox;
  let entry: Entry | undefined;
  let stopped = false;
  let recipient = owner.actorId;
  let confirmation: Confirmation | undefined;

  function live(expiresAt: number, now = owner.expiryNow()) {
    return Number.isFinite(expiresAt) && Number.isFinite(now) && expiresAt > now;
  }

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
    if (!entry) update({ ...emptyNotificationInbox, message });
  }
  function current(scope: Entry) {
    return entry === scope && !stopped && !scope.controller.signal.aborted && owner.active();
  }
  function isCurrent(view: View<K> | null): view is View<K> {
    return entry?.phase === "visible" && current(entry) && view !== null &&
      state.view === view && view.page.actorId === recipient && live(view.expiresAt);
  }

  async function load(intent: Intent) {
    if (stopped || !owner.active() || (confirmation && intent.kind === "acknowledge")) return;
    const expected = recipient;
    // Recovery rereads the original page. Newly arrived events may displace the
    // acknowledged item; the page must never contradict its immutable receipt.
    const after = confirmation ? confirmation.after : intent.after;
    const duration = intent.kind === "acknowledge" ? 2 * ownerReadDeadlineMs : ownerReadDeadlineMs;
    const scope: Entry = {
      controller: new AbortController(),
      deadline: createHttpDeadline(duration),
      phase: "pending",
    };
    const previous = entry;
    entry = scope;
    retire(previous);
    const signal = scope.controller.signal;
    const failure = () => confirmation ? inconsistentReadback
      : intent.kind === "acknowledge" ? unknownAcknowledgement : readFailure;

    function admitPending() {
      if (!current(scope) || scope.phase !== "pending") return false;
      if (scope.deadline.remaining() > 0) return true;
      hide(failure());
      return false;
    }

    try {
      if (!admitPending()) return;
      scope.timer = setTimeout(() => {
        if (current(scope) && scope.phase === "pending") hide(failure());
      }, Math.ceil(scope.deadline.remaining()));
      update({ ...emptyNotificationInbox, busy: true });
      if (!admitPending()) return;

      let receiptExpiry = Number.POSITIVE_INFINITY;
      if (intent.kind === "acknowledge") {
        if (!expected) throw new Error("INVALID_RECEIPT");
        const receipt = await owner.acknowledge(signal, expected, intent.id);
        if (!admitPending()) return;
        if (receipt.value.actorId !== expected || receipt.value.id !== intent.id ||
            receipt.value.read !== true || !live(receipt.expiresAt)) throw new Error("INVALID_RECEIPT");
        receiptExpiry = receipt.expiresAt;
        // The receipt's fact is durable even if the subsequent presentation
        // read fails, expires, or the device loses focus. Never replay here.
        confirmation = Object.freeze({ actorId: expected, id: intent.id, after });
      }

      const result = await owner.read(signal, expected, after);
      if (!admitPending()) return;
      const expiresAt = Math.min(receiptExpiry, result.expiresAt);
      const page = result.value;
      const admittedAt = owner.expiryNow();
      if (!live(expiresAt, admittedAt) || typeof page.actorId !== "string" || page.actorId.length === 0 ||
          (expected !== undefined && page.actorId !== expected)) throw new Error("INVALID_RECEIPT");
      if (confirmation && (page.actorId !== confirmation.actorId ||
          page.items.some(item => item.id === confirmation?.id && !item.read))) {
        throw new Error("INCONSISTENT_NOTIFICATION_READBACK");
      }
      recipient = page.actorId;
      confirmation = undefined;

      clearTimeout(scope.timer);
      scope.phase = "visible";
      scope.timer = setTimeout(() => {
        if (current(scope)) void load({ kind: "read", after });
      }, Math.min(15000, Math.max(0, expiresAt - admittedAt)));
      update({ view: { page, expiresAt, after }, busy: false, message: "" });
    } catch {
      if (current(scope)) hide(failure());
    }
  }

  return {
    isCurrent,
    sync() { if (!owner.active()) hide(); else if (!entry && !stopped) void load({ kind: "read" }); },
    refresh() { if (!state.busy) return load({ kind: "read" }); },
    more(view: View<K>) {
      if (isCurrent(view) && view.page.nextCursor) return load({ kind: "read", after: view.page.nextCursor });
    },
    latest(view: View<K>) { if (isCurrent(view)) return load({ kind: "read" }); },
    mark(view: View<K>, id: string) {
      if (isCurrent(view) && view.page.items.some(item => item.id === id && !item.read)) {
        return load({ kind: "acknowledge", after: view.after, id });
      }
    },
    hide: () => hide(),
    stop() {
      if (!stopped) {
        stopped = true;
        confirmation = undefined;
        hide();
      }
    },
  };
}

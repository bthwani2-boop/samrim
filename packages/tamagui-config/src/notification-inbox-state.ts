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
  expiryNow: () => number;
  actorId?: string;
  read: (signal: AbortSignal, expected?: string, after?: string) => Promise<Verified<InboxPage<K>>>;
  acknowledge: (signal: AbortSignal, expected: string, id: string) => Promise<Verified<Receipt>>;
}>;
type Intent = Readonly<{ kind: "read"; after?: string | undefined }> |
  Readonly<{ kind: "acknowledge"; id: string; after?: string | undefined }>;
type Timer = ReturnType<typeof setTimeout>;
type Pending = { kind: "pending"; controller: AbortController; deadline: HttpDeadline; timer?: Timer | undefined };
type Visible<K extends string> = { kind: "visible"; view: View<K>; timer?: Timer | undefined };
type Confirmation = Readonly<{ actorId: string; id: string; after?: string | undefined }>;

export const emptyNotificationInbox = Object.freeze({ view: null, busy: false, message: "" } as const);
const ownerReadDeadlineMs = 20_000;
const readFailure = "تعذّر التحقق من الإشعارات. أعد القراءة بعد التحقق من حسابك.";
const unknownAcknowledgement = "لم تتأكد نتيجة تحديد الإشعار كمقروء. أعد قراءة الإشعارات قبل المحاولة.";
const inconsistentReadback = "تأكد إقرار القراءة، ولم يتأكد اتساق أحدث حالة الإشعارات. أعد القراءة.";

// One recipient-scoped presentation lifecycle. DSH owns the notification
// and its acknowledgement. A pending observation owns the complete operation
// until the final settlement, including timer cleanup and view installation.
export function createNotificationInbox<K extends string>(owner: Owner<K>, publish: (state: InboxState<K>) => void) {
  type Scope = Pending | Visible<K>;
  // A user interaction borrows the exact presented receipt until its first
  // owner dispatch. Renewal is a fresh read, not authority to act on a view.
  type Origin = { kind: "interaction" | "renewal"; source: Visible<K> };
  let scope: Scope | undefined;
  let state: InboxState<K> = emptyNotificationInbox;
  let stopped = false;
  let recipient = owner.actorId;
  let confirmation: Confirmation | undefined;

  const owns = (candidate: Scope) => !stopped && scope === candidate;
  function active() {
    try { return owner.active(); } catch { return false; }
  }
  function expiryNow() {
    try { return owner.expiryNow(); } catch { return Infinity; }
  }
  function live(expiresAt: number, now = expiryNow()) {
    return Number.isFinite(expiresAt) && Number.isFinite(now) && expiresAt > now;
  }
  function clearTimer(candidate: Scope) {
    const timer = candidate.timer;
    candidate.timer = undefined;
    clearTimeout(timer);
  }
  function retire(candidate: Scope | undefined) {
    if (!candidate) return;
    try { clearTimer(candidate); }
    finally { if (candidate.kind === "pending") candidate.controller.abort(); }
  }

  // Remove authority before any cleanup callback can reenter. Publish only
  // if the same hidden state still owns the view after cleanup.
  function hide(message = "") {
    const previous = scope;
    scope = undefined;
    const hidden = Object.freeze({ ...emptyNotificationInbox, message });
    state = hidden;
    try { retire(previous); }
    finally { if (state === hidden) publish(hidden); }
  }
  function visible(view: View<K> | null): Visible<K> | undefined {
    const candidate = scope;
    if (candidate?.kind !== "visible" || candidate.view !== view || !owns(candidate)) return;
    if (view.page.actorId !== recipient || !active() || !live(view.expiresAt) || !owns(candidate)) return;
    return candidate;
  }
  function isCurrent(view: View<K> | null): view is View<K> {
    return visible(view) !== undefined;
  }

  async function load(intent: Intent, origin?: Origin) {
    const previous = scope;
    if (stopped || previous?.kind === "pending" || (origin && previous !== origin.source) ||
        (confirmation && intent.kind === "acknowledge") || !active() || stopped || scope !== previous) return;
    const interactionExpiry = origin?.kind === "interaction" ? origin.source.view.expiresAt : undefined;
    const expected = recipient;
    // Read the original cursor when reconciling an acknowledged event.
    const after = confirmation ? confirmation.after : intent.after;
    const duration = intent.kind === "acknowledge" ? 2 * ownerReadDeadlineMs : ownerReadDeadlineMs;
    const candidate: Pending = {
      kind: "pending", controller: new AbortController(), deadline: createHttpDeadline(duration),
    };
    if (stopped || scope !== previous) return;
    const busy = Object.freeze({ ...emptyNotificationInbox, busy: true });
    scope = candidate;
    state = busy;
    const signal = candidate.controller.signal;
    const failure = () => confirmation ? inconsistentReadback
      : intent.kind === "acknowledge" ? unknownAcknowledgement : readFailure;

    // Every dispatch and settlement uses the same original deadline.
    // Read the elapsed clock last, then verify ownership again, so a
    // reentrant activity/clock observation cannot admit a retired request.
    function admit(stage: "dispatch" | "settlement", expiresAt?: number) {
      if (!owns(candidate) || signal.aborted) return false;
      const foreground = active();
      const cutoff = stage === "dispatch" ? interactionExpiry : expiresAt;
      const currentExpiry = cutoff === undefined || live(cutoff);
      const remaining = candidate.deadline.remaining();
      if (!owns(candidate) || signal.aborted) return false;
      if (!foreground || !currentExpiry || remaining <= 0) {
        hide(!foreground ? "" : stage === "dispatch" && !currentExpiry
          ? "انتهت صلاحية عرض الإشعارات. أعد القراءة."
          : stage === "dispatch" && !confirmation ? readFailure : failure());
        return false;
      }
      return true;
    }
    function installTimer(callback: () => void, delay: number) {
      const timer = setTimeout(callback, delay);
      if (!owns(candidate)) { clearTimeout(timer); return false; }
      candidate.timer = timer;
      return true;
    }

    try {
      retire(previous);
      if (!admit("dispatch")) return;
      if (!installTimer(() => {
        if (owns(candidate)) hide(failure());
      }, Math.ceil(candidate.deadline.remaining()))) return;
      if (!admit("dispatch")) return;
      publish(busy);
      if (!admit("dispatch")) return;

      let receiptExpiry: number | undefined;
      if (intent.kind === "acknowledge") {
        if (!expected) throw new Error("INVALID_RECEIPT");
        const receipt = await owner.acknowledge(signal, expected, intent.id);
        if (!admit("settlement")) return;
        if (receipt.value.actorId !== expected || receipt.value.id !== intent.id ||
            receipt.value.read !== true || !live(receipt.expiresAt)) throw new Error("INVALID_RECEIPT");
        if (!admit("settlement", receipt.expiresAt)) return;
        receiptExpiry = receipt.expiresAt;
        // This confirmed durable fact survives a failed, expired or
        // interrupted readback; it cannot be cleared by timer retirement.
        confirmation = Object.freeze({ actorId: expected, id: intent.id, after });
        if (!admit("settlement", receiptExpiry)) return;
      }

      const result = await owner.read(signal, expected, after);
      if (!admit("settlement")) return;
      const expiresAt = Math.min(receiptExpiry ?? Infinity, result.expiresAt);
      const page = result.value;
      if (typeof page.actorId !== "string" || !page.actorId ||
          (expected !== undefined && page.actorId !== expected)) throw new Error("INVALID_RECEIPT");
      if (confirmation && (page.actorId !== confirmation.actorId ||
          page.items.some(item => item.id === confirmation?.id && !item.read))) {
        throw new Error("INCONSISTENT_NOTIFICATION_READBACK");
      }

      const view = Object.freeze({ page, expiresAt, after });
      const next = Object.freeze({ view, busy: false, message: "" });
      const admitted: Visible<K> = { kind: "visible", view };
      // Disarm the operation timer while it still owns the pending scope.
      // A new visible timer is provisional until all original authority
      // (recipient, foreground, expiry and elapsed window) is rechecked.
      clearTimer(candidate);
      if (!admit("settlement", expiresAt)) return;
      const delay = Math.min(15_000, Math.max(0, expiresAt - expiryNow()));
      if (!installTimer(() => {
        if (!owns(admitted)) return;
        if (!active()) { if (owns(admitted)) hide(); return; }
        if (owns(admitted)) void load({ kind: "read", after }, { kind: "renewal", source: admitted });
      }, delay)) return;
      if (!admit("settlement", expiresAt)) return;

      admitted.timer = candidate.timer;
      candidate.timer = undefined;
      scope = admitted;
      recipient = page.actorId;
      confirmation = undefined;
      state = next;
      publish(next);
    } catch {
      if (owns(candidate)) hide(failure());
    }
  }

  return {
    isCurrent,
    sync() {
      if (stopped) return;
      if (!active()) hide();
      else if (!scope) void load({ kind: "read" });
    },
    refresh() { return load({ kind: "read" }); },
    more(view: View<K>) {
      const initiating = visible(view);
      if (initiating && view.page.nextCursor) return load({ kind: "read", after: view.page.nextCursor }, { kind: "interaction", source: initiating });
    },
    latest(view: View<K>) {
      const initiating = visible(view);
      if (initiating) return load({ kind: "read" }, { kind: "interaction", source: initiating });
    },
    mark(view: View<K>, id: string) {
      const initiating = visible(view);
      if (initiating && view.page.items.some(item => item.id === id && !item.read)) {
        return load({ kind: "acknowledge", after: view.after, id }, { kind: "interaction", source: initiating });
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

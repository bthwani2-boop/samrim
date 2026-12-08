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
type Hidden = Readonly<{ kind: "hidden" }>;
type Closed = Readonly<{ kind: "closed" }>;
type Pending = {
  kind: "pending"; controller: AbortController; deadline: HttpDeadline;
  failure: () => string; timer?: Timer | undefined;
};
type Visible<K extends string> = { kind: "visible"; view: View<K>; timer?: Timer | undefined };
type Confirmation = Readonly<{ actorId: string; id: string; after?: string | undefined }>;

export const emptyNotificationInbox = Object.freeze({ view: null, busy: false, message: "" } as const);
const ownerReadDeadlineMs = 20_000;
const readFailure = "تعذّر التحقق من الإشعارات. أعد القراءة بعد التحقق من حسابك.";
const unknownAcknowledgement = "لم تتأكد نتيجة تحديد الإشعار كمقروء. أعد قراءة الإشعارات قبل المحاولة.";
const inconsistentReadback = "تأكد إقرار القراءة، ولم يتأكد اتساق أحدث حالة الإشعارات. أعد القراءة.";
const expiredInteraction = "انتهت صلاحية عرض الإشعارات. أعد القراءة.";

// One recipient-scoped presentation generation owns hidden, pending, visible
// and closed authority. Identity supplies the time anchor; timers are only
// wake-ups. DSH alone owns the recipient and the durable acknowledgement.
export function createNotificationInbox<K extends string>(owner: Owner<K>, publish: (state: InboxState<K>) => void) {
  type Scope = Hidden | Pending | Visible<K> | Closed;
  type Origin = { kind: "interaction" | "renewal"; source: Visible<K> };
  let scope: Scope = { kind: "hidden" };
  let recipient = owner.actorId;
  let confirmation: Confirmation | undefined;

  const owns = (candidate: Scope) => scope === candidate && candidate.kind !== "closed";
  const readError = () => confirmation ? inconsistentReadback : readFailure;
  function active() {
    try { return owner.active(); } catch { return false; }
  }
  function expiryNow() {
    try { return owner.expiryNow(); } catch { return NaN; }
  }
  function live(expiresAt: number, instant: number) {
    return Number.isFinite(expiresAt) && Number.isFinite(instant) && expiresAt > instant;
  }
  function clearTimer(candidate: Pending | Visible<K>) {
    const timer = candidate.timer;
    candidate.timer = undefined;
    clearTimeout(timer);
  }
  function retire(candidate: Scope) {
    if (candidate.kind !== "pending" && candidate.kind !== "visible") return;
    try { clearTimer(candidate); }
    finally { if (candidate.kind === "pending") candidate.controller.abort(); }
  }

  // Replace even a hidden generation before invoking potentially reentrant
  // cleanup. A retired caller cannot open or publish a successor.
  function conceal(message = "", close = false) {
    const previous = scope;
    if (previous.kind === "closed") return;
    const next: Hidden | Closed = close ? { kind: "closed" } : { kind: "hidden" };
    scope = next;
    if (close) confirmation = undefined;
    const hidden = Object.freeze({ ...emptyNotificationInbox, message });
    try { retire(previous); }
    finally { if (scope === next) publish(hidden); }
  }
  function visible(view: View<K> | null): Visible<K> | undefined {
    const candidate = scope;
    if (candidate.kind !== "visible" || candidate.view !== view || !owns(candidate)) return;
    const foreground = active();
    const instant = expiryNow();
    if (!owns(candidate) || view.page.actorId !== recipient || !foreground || !live(view.expiresAt, instant)) return;
    return candidate;
  }
  function isCurrent(view: View<K> | null): view is View<K> {
    return visible(view) !== undefined;
  }

  // Foreground events and scheduled renewals observe the same generation.
  // No old receipt can stay visible merely because its timer was delayed.
  function reconcile(timerSource?: Visible<K>) {
    const previous = scope;
    if (!owns(previous) || (timerSource && previous !== timerSource)) return;
    const foreground = active();
    const instant = expiryNow();
    const elapsed = previous.kind === "pending" ? previous.deadline.remaining() : undefined;
    if (!owns(previous)) return;
    if (!foreground) { conceal(); return; }
    if (!Number.isFinite(instant) || (elapsed !== undefined && !(elapsed > 0))) {
      conceal(previous.kind === "pending" ? previous.failure() : readError());
      return;
    }
    if (previous.kind === "hidden") void load({ kind: "read" });
    else if (previous.kind === "visible" && (timerSource || !live(previous.view.expiresAt, instant))) {
      void load({ kind: "read", after: previous.view.after }, { kind: "renewal", source: previous });
    }
  }

  async function load(intent: Intent, origin?: Origin) {
    const previous = scope;
    if (!owns(previous) || previous.kind === "pending" || (origin && previous !== origin.source) ||
        (confirmation && intent.kind === "acknowledge")) return;
    const foreground = active();
    if (!owns(previous)) return;
    if (!foreground) {
      if (previous.kind === "visible") conceal();
      return;
    }
    const interactionExpiry = origin?.kind === "interaction" ? origin.source.view.expiresAt : undefined;
    const expected = recipient;
    // A confirmed acknowledgement survives failed readback, including blur.
    const after = confirmation ? confirmation.after : intent.after;
    const duration = intent.kind === "acknowledge" ? 2 * ownerReadDeadlineMs : ownerReadDeadlineMs;
    let acknowledgementDispatched = false;
    const failure = () => confirmation ? inconsistentReadback
      : acknowledgementDispatched ? unknownAcknowledgement : readFailure;
    const candidate: Pending = {
      kind: "pending", controller: new AbortController(), deadline: createHttpDeadline(duration), failure,
    };
    if (!owns(previous)) return;
    const busy = Object.freeze({ ...emptyNotificationInbox, busy: true });
    scope = candidate;
    const signal = candidate.controller.signal;

    // All dispatches and settlements require both a valid Identity instant
    // and the original elapsed budget. Interactions borrow the old view only
    // through dispatch; subsequent settlement uses fresh owner evidence.
    function admit(stage: "dispatch" | "settlement", expiresAt?: number) {
      if (!owns(candidate) || signal.aborted) return;
      const foreground = active();
      const instant = expiryNow();
      const cutoff = stage === "dispatch" ? interactionExpiry : expiresAt;
      const remaining = candidate.deadline.remaining();
      if (!owns(candidate) || signal.aborted) return;
      if (!foreground) { conceal(); return; }
      if (!Number.isFinite(instant) || !(remaining > 0)) { conceal(failure()); return; }
      if (cutoff !== undefined && !live(cutoff, instant)) {
        conceal(stage === "dispatch" ? expiredInteraction : failure());
        return;
      }
      return { instant, remaining };
    }
    function installTimer(callback: () => void, delay: number) {
      const timer = setTimeout(callback, delay);
      if (!owns(candidate)) { clearTimeout(timer); return false; }
      candidate.timer = timer;
      return true;
    }

    try {
      retire(previous);
      const initial = admit("dispatch");
      if (!initial) return;
      if (!installTimer(() => {
        if (owns(candidate)) conceal(failure());
      }, Math.ceil(initial.remaining))) return;
      if (!admit("dispatch")) return;
      publish(busy);
      if (!admit("dispatch")) return;

      let receiptExpiry: number | undefined;
      if (intent.kind === "acknowledge") {
        if (!expected) throw new Error("INVALID_RECEIPT");
        acknowledgementDispatched = true;
        const receipt = await owner.acknowledge(signal, expected, intent.id);
        if (!admit("settlement")) return;
        if (receipt.value.actorId !== expected || receipt.value.id !== intent.id ||
            receipt.value.read !== true || !Number.isFinite(receipt.expiresAt)) throw new Error("INVALID_RECEIPT");
        if (!admit("settlement", receipt.expiresAt)) return;
        receiptExpiry = receipt.expiresAt;
        confirmation = Object.freeze({ actorId: expected, id: intent.id, after });
        if (!admit("settlement", receiptExpiry)) return;
      }

      const result = await owner.read(signal, expected, after);
      if (!admit("settlement")) return;
      if (!Number.isFinite(result.expiresAt)) throw new Error("INVALID_RECEIPT");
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
      // The pending generation keeps authority until timer transfer and the
      // final foreground/time checks succeed. A retired callback is inert.
      clearTimer(candidate);
      const ready = admit("settlement", expiresAt);
      if (!ready) return;
      const delay = Math.min(15_000, expiresAt - ready.instant);
      if (!installTimer(() => reconcile(admitted), delay)) return;
      if (!admit("settlement", expiresAt)) return;

      admitted.timer = candidate.timer;
      candidate.timer = undefined;
      scope = admitted;
      recipient = page.actorId;
      confirmation = undefined;
      publish(next);
    } catch {
      if (owns(candidate)) conceal(failure());
    }
  }

  return {
    isCurrent,
    sync() { reconcile(); },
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
    hide: () => conceal(),
    stop: () => conceal("", true),
  };
}

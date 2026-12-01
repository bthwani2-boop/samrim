import type { NotificationPage, NotificationReadReceipt } from "@bthwani/dsh";

type Verified<T> = Readonly<{ value: T; expiresAt: number }>;
type View = Readonly<{ page: NotificationPage; expiresAt: number; after?: string | undefined }>;
type State = Readonly<{ view: View | null; busy: boolean; message: string }>;
type Owner = Readonly<{
  active: () => boolean;
  read: (signal: AbortSignal, expected?: string, after?: string) => Promise<Verified<NotificationPage>>;
  acknowledge: (signal: AbortSignal, expected: string, id: string) => Promise<Verified<NotificationReadReceipt>>;
}>;
type Entry = {
  controller: AbortController;
  expiry?: ReturnType<typeof setTimeout> | undefined;
  refresh?: ReturnType<typeof setTimeout> | undefined;
};
export const emptyNotificationInbox: State = { view: null, busy: false, message: "" };
const readFailure = "تعذّر التحقق من الإشعارات. أعد القراءة بعد التحقق من حسابك.";
const writeFailure = "لم تتأكد نتيجة القراءة. أعد قراءة الإشعارات قبل المحاولة مجددًا.";
const live = (expires: number) => Number.isFinite(expires) && expires > Date.now();

// The presentation never owns notification state. Only a current, bounded
// owner receipt may be visible. Blur, account change or expiry drops it.
export function createNotificationInbox(owner: Owner, publish: (state: State) => void) {
  let state = emptyNotificationInbox;
  let entry: Entry | undefined;
  let stopped = false;
  function update(next: State) { state = next; publish(next); }
  function current(scope: Entry) {
    return !stopped && entry === scope && !scope.controller.signal.aborted && owner.active();
  }
  function isCurrent(view: View | null): view is View {
    return entry !== undefined && current(entry) && view !== null && state.view === view && live(view.expiresAt);
  }
  function hide(message = "") {
    const previous = entry;
    entry = undefined;
    if (previous) {
      clearTimeout(previous.expiry);
      clearTimeout(previous.refresh);
      previous.controller.abort();
    }
    update({ ...emptyNotificationInbox, message });
  }
  function start(): Entry | undefined {
    if (stopped) return;
    hide();
    if (!owner.active()) return;
    const scope = { controller: new AbortController() };
    entry = scope;
    update({ ...emptyNotificationInbox, busy: true });
    return scope;
  }
  function show(scope: Entry, result: Verified<NotificationPage>, expected?: string, after?: string) {
    if (!current(scope)) return;
    if (!live(result.expiresAt) || (expected !== undefined && result.value.actorId !== expected)) throw new Error("INBOX_SCOPE_INVALID");
    const view: View = { page: result.value, expiresAt: result.expiresAt, after };
    update({ view, busy: false, message: "" });
    // The owner must be re-read even without push transport. A successor never
    // extends the lifetime of the previous receipt.
    scope.expiry = setTimeout(() => {
      if (current(scope)) void load(view.page.actorId, after);
    }, Math.min(2147483647, Math.max(0, view.expiresAt - Date.now())));
    scope.refresh = setTimeout(() => {
      if (current(scope)) void load(view.page.actorId, after);
    }, 15000);
  }
  async function load(expected?: string, after?: string) {
    const scope = start();
    if (!scope) return;
    try {
      const result = await owner.read(scope.controller.signal, expected, after);
      show(scope, result, expected, after);
    } catch {
      if (current(scope)) hide(readFailure);
    }
  }
  async function mark(view: View, id: string) {
    if (!isCurrent(view) || !view.page.items.some(item => item.id === id && !item.read)) return;
    const scope = start();
    if (!scope) return;
    const actor = view.page.actorId;
    try {
      const receipt = await owner.acknowledge(scope.controller.signal, actor, id);
      if (!current(scope)) return;
      if (!live(receipt.expiresAt) || receipt.value.actorId !== actor || receipt.value.id !== id || !receipt.value.read) throw new Error("INBOX_RECEIPT_INVALID");
      const result = await owner.read(scope.controller.signal, actor, view.after);
      show(scope, { value: result.value, expiresAt: Math.min(receipt.expiresAt, result.expiresAt) }, actor, view.after);
    } catch {
      if (current(scope)) hide(writeFailure);
    }
  }
  return {
    isCurrent,
    sync() { if (!owner.active()) hide(); else if (!entry && !stopped) void load(); },
    refresh: () => load(),
    more(view: View) { if (isCurrent(view) && view.page.nextCursor) return load(view.page.actorId, view.page.nextCursor); },
    latest(view: View) { if (isCurrent(view)) return load(view.page.actorId); },
    mark,
    hide: () => hide(),
    stop() { if (!stopped) { stopped = true; hide(); } },
  };
}

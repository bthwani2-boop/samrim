import { type CustomerCartDirectory, type CustomerCheckoutIntentReceipt, checkoutCompositionMaxChildren, DshPublicError } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import type { PrivatePresentationScope } from "../access/private-presentation-scope.ts";

type Context = Readonly<{ after: string | undefined; actor: string | undefined; familyId: string | undefined }>;
export type MultiStorePage = Readonly<{ kind: "ready"; generation: number; page: CustomerCartDirectory; after: string | undefined; familyId: string | undefined }>;
type State = MultiStorePage | { kind: "hidden" | "loading" | "signed-out" } | { kind: "unavailable"; context: Context };
export type MultiStoreView = Readonly<{ state: State; selected: ReadonlyMap<string, CustomerCheckoutIntentReceipt> }>;
type Transport = Readonly<{
  list: (signal: AbortSignal, after?: string, actor?: string, familyId?: string) => Promise<{ value: CustomerCartDirectory; expiresAt: number; familyId?: string }>;
  verify: (signal: AbortSignal, actor?: string, familyId?: string) => Promise<{ actorId: string; role: string; sessionExpiresAt: string; familyId?: string }>;
}>;
const emptySelection: ReadonlyMap<string, CustomerCheckoutIntentReceipt> = new Map();
export const hiddenMultiStoreView: MultiStoreView = { state: { kind: "hidden" }, selected: emptySelection };
const first: Context = { after: undefined, actor: undefined, familyId: undefined };

// Page generations fence child effects; only the shared foreground scope
// admits time, including evidence contributed by selected checkout attempts.
export function openMultiStoreCheckout(scope: PrivatePresentationScope, transport: Transport, publish: (view: MultiStoreView) => void) {
  const entry = new AbortController();
  let state: State = { kind: "loading" };
  let selected = emptySelection;
  let request: AbortController | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  let generation = 0;
  let owner: Context | undefined;

  function active() { return !entry.signal.aborted && scope.isCurrent(); }
  function emit() { publish({ state, selected }); }
  function stop(next: State) {
    if (entry.signal.aborted) return;
    entry.abort();
    request?.abort();
    request = null;
    clearInterval(timer);
    selected = emptySelection;
    state = next;
    emit();
  }
  function reject(error: unknown, context: Context) {
    if (!active()) return;
    if (error instanceof DshPublicError && [401,403].includes(error.status)) {
      stop({ kind: "signed-out" });
    } else {
      state = { kind: "unavailable", context };
      emit();
    }
  }
  function admit(expiresAt: number | null) {
    if (!active()) return false;
    if (expiresAt === null || !scope.admitExpiry(expiresAt)) {
      stop({ kind: "signed-out" });
      return false;
    }
    return active();
  }
  async function load(context: Context) {
    if (!active() || request) return;
    const controller = new AbortController();
    request = controller;
    state = { kind: "loading" };
    emit();
    const owns = () => active() && request === controller && !controller.signal.aborted;
    try {
      if (!owns()) return;
      const result = await transport.list(controller.signal, context.after, context.actor, context.familyId);
      if (!owns()) return;
      if (context.actor !== undefined && (result.value.actorId !== context.actor || result.familyId !== context.familyId)) {
        stop({ kind: "signed-out" });
        return;
      }
      if (!admit(result.expiresAt) || !owns()) return;
      owner = { after: context.after, actor: result.value.actorId, familyId: result.familyId };
      state = { kind: "ready", generation: ++generation, page: result.value, after: context.after, familyId: result.familyId };
      emit();
    } catch (error) {
      if (owns()) reject(error, context);
    } finally {
      if (request === controller) request = null;
    }
  }
  async function verify() {
    if (!active() || checking || request || state.kind !== "ready" || !owner) return;
    const context = owner;
    checking = true;
    try {
      const session = await transport.verify(entry.signal, context.actor, context.familyId);
      if (!active()) return;
      if (session.actorId !== context.actor || session.familyId !== context.familyId || session.role !== "customer") {
        stop({ kind: "signed-out" });
        return;
      }
      admit(identitySessionExpiryMilliseconds(session.sessionExpiresAt));
    } catch (error) {
      if (active()) {
        // Verification failure cannot leave any previously selected private
        // receipts visible or usable. A fresh entry must re-admit them.
        if (error instanceof DshPublicError && [401,403].includes(error.status)) stop({ kind: "signed-out" });
        else stop({ kind: "unavailable", context });
      }
    } finally { checking = false; }
  }
  function isCurrent(page: MultiStorePage) { return active() && state === page; }
  function pageScope(page: MultiStorePage): PrivatePresentationScope {
    return { isCurrent: () => isCurrent(page), admitExpiry: expiresAt => isCurrent(page) && admit(expiresAt) && isCurrent(page) };
  }
  function select(page: MultiStorePage, receipts: ReadonlyMap<string, CustomerCheckoutIntentReceipt>) {
    if (!isCurrent(page) || receipts.size > checkoutCompositionMaxChildren) return;
    for (const [store, receipt] of receipts) {
      if (store !== receipt.storeId || receipt.actorId !== page.page.actorId) return;
    }
    selected = new Map(receipts);
    emit();
  }
  function next(page: MultiStorePage) {
    if (!isCurrent(page) || !page.page.nextCursor) return;
    void load({ after: page.page.nextCursor, actor: page.page.actorId, familyId: page.familyId });
  }
  function restart(page: MultiStorePage) {
    if (!isCurrent(page)) return;
    void load({ after: undefined, actor: page.page.actorId, familyId: page.familyId });
  }
  function retry(view: State, reopen: () => void) {
    if (state !== view || view.kind !== "unavailable" || !scope.isCurrent()) return;
    if (active()) void load(view.context);
    else reopen();
  }
  if (active()) {
    timer = setInterval(() => void verify(), 15000);
    void load(first);
  } else entry.abort();
  return { pageScope, select, next, restart, retry, signedOut: (page: MultiStorePage) => { if (isCurrent(page)) stop({ kind: "signed-out" }); }, dispose: () => stop({ kind: "hidden" }) };
}

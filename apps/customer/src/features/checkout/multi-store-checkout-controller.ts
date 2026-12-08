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
export const hiddenMultiStoreView: MultiStoreView = { state: { kind: "hidden" }, selected: new Map() };
const first: Context = { after: undefined, actor: undefined, familyId: undefined };
type Read = Readonly<{ controller: AbortController; context: Context }>;

function signedOut(error: unknown) {
  return error instanceof DshPublicError && [401,403].includes(error.status);
}

// One foreground visit owns its directory, read slot and selections.
// Settlement releases the read before publishing a navigable page.
// Retirement withdraws the projection before synchronous abort observers.
export function openMultiStoreCheckout(scope: PrivatePresentationScope, transport: Transport, publish: (view: MultiStoreView) => void) {
  const entry = new AbortController();
  let retired = false;
  let reopening = false;
  let state: State = { kind: "loading" };
  let selected = new Map<string, CustomerCheckoutIntentReceipt>();
  let request: Read | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  let generation = 0;
  let owner: Context | undefined;

  function active() {
    if (retired) return false;
    const visible = scope.isCurrent();
    return visible && !retired;
  }
  function owns(read: Read) {
    return request === read && active() && request === read && !read.controller.signal.aborted;
  }
  function emit(next: State = state) {
    state = Object.freeze(next);
    publish({ state, selected: new Map(selected) });
  }
  function stop(next: State) {
    if (retired) return;
    retired = true;
    const previous = request;
    request = null;
    owner = undefined;
    clearInterval(timer);
    selected = new Map();
    try { emit(next); }
    finally {
      try { previous?.controller.abort(); }
      finally { entry.abort(); }
    }
  }
  function admit(expiresAt: number | null, current: () => boolean = active) {
    if (!current()) return false;
    const admitted = expiresAt !== null && scope.admitExpiry(expiresAt);
    if (!current()) return false;
    if (!admitted) { stop({ kind: "signed-out" }); return false; }
    return true;
  }
  function settle(read: Read, next: State) {
    if (!owns(read)) return;
    request = null;
    emit(next);
  }

  async function load(context: Context, expected: State) {
    if (state !== expected || !active() || state !== expected || request) return;
    const read: Read = { controller: new AbortController(), context };
    request = read;
    try {
      emit({ kind: "loading" });
      if (!owns(read)) return;
      const result = await transport.list(read.controller.signal, read.context.after, read.context.actor, read.context.familyId);
      if (!owns(read)) return;
      if (context.actor !== undefined && (result.value.actorId !== context.actor || result.familyId !== context.familyId)) {
        stop({ kind: "signed-out" });
        return;
      }
      if (!admit(result.expiresAt, () => owns(read))) return;
      owner = { after: context.after, actor: result.value.actorId, familyId: result.familyId };
      settle(read, { kind: "ready", generation: ++generation, page: result.value, after: context.after, familyId: result.familyId });
    } catch (error) {
      if (!owns(read)) return;
      if (signedOut(error)) stop({ kind: "signed-out" });
      else settle(read, { kind: "unavailable", context });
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
      if (active()) stop(signedOut(error) ? { kind: "signed-out" } : { kind: "unavailable", context });
    } finally { checking = false; }
  }
  function isCurrent(page: MultiStorePage) {
    return state === page && active() && state === page;
  }
  function pageScope(page: MultiStorePage): PrivatePresentationScope {
    const current = () => isCurrent(page);
    return { isCurrent: current, admitExpiry: expiresAt => admit(expiresAt, current) };
  }
  function select(page: MultiStorePage, receipts: ReadonlyMap<string, CustomerCheckoutIntentReceipt>) {
    if (!isCurrent(page) || receipts.size > checkoutCompositionMaxChildren) return;
    const next = new Map(receipts);
    for (const [store, receipt] of next) {
      if (store !== receipt.storeId || receipt.actorId !== page.page.actorId) return;
      // Earlier pages retain their admitted selection; only a current
      // directory page may contribute a new or replacement selection.
      if (selected.get(store) !== receipt && !page.page.carts.some(cart => cart.storeId === store)) return;
    }
    if (!isCurrent(page) || next.size > checkoutCompositionMaxChildren) return;
    selected = next;
    emit();
  }
  function next(page: MultiStorePage) {
    if (isCurrent(page) && page.page.nextCursor)
      void load({ after: page.page.nextCursor, actor: page.page.actorId, familyId: page.familyId }, page);
  }
  function restart(page: MultiStorePage) {
    if (isCurrent(page)) void load({ after: undefined, actor: page.page.actorId, familyId: page.familyId }, page);
  }
  function retry(view: State, reopen: () => void) {
    if (state !== view || view.kind !== "unavailable" || !scope.isCurrent() || state !== view) return;
    if (!retired) void load(view.context, view);
    else if (!reopening) { reopening = true; reopen(); }
  }
  if (active()) {
    timer = setInterval(() => void verify(), 15000);
    void load(first, state);
  } else stop({ kind: "hidden" });
  return { pageScope, select, next, restart, retry, signedOut: (page: MultiStorePage) => { if (isCurrent(page)) stop({ kind: "signed-out" }); }, dispose: () => stop({ kind: "hidden" }) };
}

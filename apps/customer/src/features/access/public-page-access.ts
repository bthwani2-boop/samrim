import { DshPublicError, type PublicPage } from "@bthwani/dsh";

// The SDK owns the HTTP status/code contract. Unclassified failures are not
// authoritative recovery instructions and cannot preserve a stale snapshot.
export function publicFailureCode(reason: unknown): string {
  return reason instanceof DshPublicError ? reason.code : "UNKNOWN";
}

export function retainsPublicContinuation(code: string): boolean {
  return code === "OWNER_NETWORK_UNAVAILABLE" || code === "OWNER_UNAVAILABLE";
}

// Admission of a continuation is atomic: never mix revisions or repeated IDs.
export function mergePublicPage<T>(
  items: readonly T[],
  revision: number | undefined,
  cursor: string | undefined,
  page: Readonly<{ items: readonly T[]; revision?: number | undefined; nextCursor?: string | undefined }>,
  key: (item: T) => string,
  consumedCursors?: ReadonlySet<string>,
): T[] | null {
  if (cursor !== undefined && (page.revision !== revision || page.nextCursor === cursor ||
      (page.nextCursor !== undefined && consumedCursors?.has(page.nextCursor)))) return null;
  const seen = new Set(items.map(key));
  for (const item of page.items) {
    const id = key(item);
    if (seen.has(id)) return null;
    seen.add(id);
  }
  return [...items, ...page.items];
}

type Projection<T, Context> = Readonly<{
  items: readonly T[];
  nextCursor?: string | undefined;
  revision?: number | undefined;
  context?: Context | undefined;
  error?: string | undefined;
}>;

type PublicPageSnapshot<T, Context> = Projection<T, Context> & Readonly<{
  loading: boolean;
  loadingMore: boolean;
}>;

type PublicPagePort<T, Context> = Readonly<{
  first: (signal: AbortSignal) => Promise<Projection<T, Context>>;
  next: (cursor: string, signal: AbortSignal) => Promise<PublicPage<T>>;
  key: (item: T) => string;
}>;

/** One presentation lifetime for every public directory and Store Offer page.
 * DSH owns receipt validation and publication; this owner admits only the
 * current view's continuation, and retires all requests when that view closes.
 */
export function createPublicPageAccess<T, Context = never>(port: PublicPagePort<T, Context>) {
  type Snapshot = PublicPageSnapshot<T, Context>;
  const initial: Snapshot = Object.freeze({ items: Object.freeze([]), loading: true, loadingMore: false });
  let snapshot = initial;
  let visit: { consumedCursors: Set<string> } | undefined;
  let pending: AbortController | undefined;
  const listeners = new Set<() => void>();

  function publish(next: Snapshot) {
    snapshot = Object.freeze({ ...next, items: Object.freeze([...next.items]) });
    for (const listener of listeners) listener();
  }

  function current(expected: Snapshot) { return visit !== undefined && snapshot === expected; }

  function retire() {
    const previous = pending;
    pending = undefined;
    previous?.abort();
  }

  async function load(previous?: Snapshot) {
    const scope = visit;
    if (!scope) return;
    const previousRequest = pending;
    const request = new AbortController();
    pending = request;
    const cursor = previous?.nextCursor;
    if (cursor === undefined) scope.consumedCursors.clear();
    const active = () => visit === scope && pending === request && !request.signal.aborted;
    publish(cursor !== undefined && previous
      ? { ...previous, loading: false, loadingMore: true, error: undefined }
      : initial);
    previousRequest?.abort();
    if (!active()) return;
    try {
      const page: Projection<T, Context> = cursor !== undefined && previous
        ? { context: previous.context, ...await port.next(cursor, request.signal) }
        : await port.first(request.signal);
      if (!active()) return;
      const items = mergePublicPage(previous?.items ?? [], previous?.revision, cursor, page, port.key, scope.consumedCursors);
      if (items === null) throw cursor === undefined
        ? new DshPublicError(502, "OWNER_RESPONSE_INVALID")
        : new DshPublicError(409, "STALE_CURSOR");
      if (cursor !== undefined) scope.consumedCursors.add(cursor);
      pending = undefined;
      publish({ ...page, items, loading: false, loadingMore: false });
    } catch (error) {
      if (!active()) return;
      pending = undefined;
      // Initial Store and Offer reads may have an unresolved sibling.
      request.abort();
      if (visit !== scope || pending !== undefined) return;
      const code = publicFailureCode(error);
      publish(previous && retainsPublicContinuation(code)
        ? { ...previous, loading: false, loadingMore: false, error: code }
        : { items: [], loading: false, loadingMore: false, error: code,
            context: code === "NOT_FOUND" ? undefined : previous?.context });
    }
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    open() {
      const scope = { consumedCursors: new Set<string>() };
      visit = scope;
      void load();
      return () => {
        if (visit !== scope) return;
        visit = undefined;
        retire();
        if (visit === undefined) publish(initial);
      };
    },
    current,
    refresh(expected: Snapshot) {
      if (current(expected)) void load();
    },
    more(expected: Snapshot) {
      if (current(expected) && pending === undefined && !expected.loading &&
          !expected.loadingMore && expected.nextCursor !== undefined) void load(expected);
    },
  };
}

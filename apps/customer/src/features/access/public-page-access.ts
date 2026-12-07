import { DshPublicError, mergePublicPage, type PublicPage } from "@bthwani/dsh";

// The SDK owns the HTTP status/code contract. Unclassified failures are not
// authoritative recovery instructions and cannot preserve a stale snapshot.
export function publicFailureCode(reason: unknown): string {
  return reason instanceof DshPublicError ? reason.code : "UNKNOWN";
}

export function retainsPublicContinuation(code: string): boolean {
  return code === "OWNER_NETWORK_UNAVAILABLE" || code === "OWNER_UNAVAILABLE";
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

type ReadGeneration = {
  controller: AbortController;
  pending: boolean;
};
type Visit = {
  consumedCursors: Set<string>;
  generation?: ReadGeneration | undefined;
};

/** One visit owns its latest read generation, including after settlement.
 * Cancellation may synchronously reenter the owner; an empty pending slot
 * cannot prove that a result still belongs to the latest generation.
 * DSH remains the authority for page receipt and continuation admission.
 */
export function createPublicPageAccess<T, Context = never>(port: PublicPagePort<T, Context>) {
  type Snapshot = PublicPageSnapshot<T, Context>;
  const initial: Snapshot = Object.freeze({ items: Object.freeze([]), loading: true, loadingMore: false });
  let snapshot = initial;
  let visit: Visit | undefined;
  const listeners = new Set<() => void>();

  function publish(next: Snapshot) {
    snapshot = Object.freeze({ ...next, items: Object.freeze([...next.items]) });
    for (const listener of listeners) listener();
  }

  function current(expected: Snapshot) {
    return visit !== undefined && snapshot === expected;
  }

  function owns(scope: Visit, generation: ReadGeneration) {
    return visit === scope && scope.generation === generation;
  }

  function reading(scope: Visit, generation: ReadGeneration) {
    return owns(scope, generation) && generation.pending && !generation.controller.signal.aborted;
  }

  function retire(generation: ReadGeneration | undefined) {
    if (!generation?.pending) return;
    generation.pending = false;
    generation.controller.abort();
  }

  function failure(previous: Snapshot | undefined, reason: unknown): Snapshot {
    const code = publicFailureCode(reason);
    return previous && retainsPublicContinuation(code)
      ? { ...previous, loading: false, loadingMore: false, error: code }
      : { items: [], loading: false, loadingMore: false, error: code,
          context: code === "NOT_FOUND" ? undefined : previous?.context };
  }

  async function load(scope: Visit, previous?: Snapshot, displaced?: ReadGeneration) {
    if (visit !== scope) return;
    const replaced = scope.generation ?? displaced;
    const generation: ReadGeneration = { controller: new AbortController(), pending: true };
    scope.generation = generation;
    const { signal } = generation.controller;
    const cursor = previous?.nextCursor;
    if (cursor === undefined) scope.consumedCursors.clear();
    // Install the new generation before notifying observers or aborting the
    // replaced one. Both are synchronous reentry points.
    publish(cursor !== undefined && previous
      ? { ...previous, loading: false, loadingMore: true, error: undefined }
      : initial);
    retire(replaced);
    if (!reading(scope, generation)) return;

    let next: Snapshot;
    try {
      const page: Projection<T, Context> = cursor !== undefined && previous
        ? { context: previous.context, ...await port.next(cursor, signal) }
        : await port.first(signal);
      if (!reading(scope, generation)) return;
      const items = mergePublicPage(previous?.items ?? [], previous?.revision, cursor, page, port.key, scope.consumedCursors);
      if (!reading(scope, generation)) return;
      if (items === null) throw cursor === undefined
        ? new DshPublicError(502, "OWNER_RESPONSE_INVALID")
        : new DshPublicError(409, "STALE_CURSOR");
      next = { ...page, items, loading: false, loadingMore: false };
      if (cursor !== undefined) scope.consumedCursors.add(cursor);
    } catch (error) {
      if (!reading(scope, generation)) return;
      next = failure(previous, error);
      generation.pending = false;
      // Initial Store and Offer reads may have an unresolved sibling. Retire
      // before abort, and recheck the exact generation even if a successor
      // has already settled by the time notification returns.
      generation.controller.abort();
      if (owns(scope, generation)) publish(next);
      return;
    }
    if (!reading(scope, generation)) return;
    generation.pending = false;
    publish(next);
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    open() {
      const previous = visit?.generation;
      const scope: Visit = { consumedCursors: new Set<string>() };
      visit = scope;
      void load(scope, undefined, previous);
      return () => {
        if (visit !== scope) return;
        visit = undefined;
        retire(scope.generation);
        if (visit === undefined) publish(initial);
      };
    },
    current,
    refresh(expected: Snapshot) {
      const scope = visit;
      if (scope && current(expected)) void load(scope);
    },
    more(expected: Snapshot) {
      const scope = visit;
      if (scope && current(expected) && !scope.generation?.pending && !expected.loading &&
          !expected.loadingMore && expected.nextCursor !== undefined) void load(scope, expected);
    },
  };
}

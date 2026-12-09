/** Recovery exclusion is local to the actual storage namespace and runtime.
 * A pending request can withdraw without affecting the granted writer.
 * The granted slot survives cancellation until the durable action settles. */
type NativeQueue = { running: boolean; waiting: Set<() => void> };
const nativeQueues = new Map<string, NativeQueue>();

function advanceNativeQueue(key: string, queue: NativeQueue): void {
  if (queue.running) return;
  const next = queue.waiting.values().next();
  if (next.done) {
    if (nativeQueues.get(key) === queue) nativeQueues.delete(key);
    return;
  }
  queue.waiting.delete(next.value);
  queue.running = true;
  next.value();
}

export async function withNativeRecoveryLock<T>(platform: string, key: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (platform !== "android" && platform !== "ios") throw new Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  const queue: NativeQueue = nativeQueues.get(key) ?? { running: false, waiting: new Set() };
  nativeQueues.set(key, queue);

  return new Promise<T>((resolve, reject) => {
    const release = () => {
      queue.running = false;
      advanceNativeQueue(key, queue);
    };
    const cancel = () => {
      // Only a still-pending request may be removed. A granted action
      // keeps exclusive ownership until its actual completion or refusal.
      if (!queue.waiting.delete(start)) return;
      signal?.removeEventListener("abort", cancel);
      reject(signal?.reason);
      advanceNativeQueue(key, queue);
    };
    const start = () => {
      void Promise.resolve().then(() => {
        signal?.removeEventListener("abort", cancel);
        signal?.throwIfAborted();
        return action();
      }).then(value => {
        resolve(value);
        release();
      }, error => {
        reject(error);
        release();
      });
    };
    queue.waiting.add(start);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    else advanceNativeQueue(key, queue);
  });
}

/** The browser owns cross-document exclusion; never substitute a local queue. */
export async function withBrowserRecoveryLock<T>(key: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (typeof navigator === "undefined" || !navigator.locks) throw new Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  return navigator.locks.request(key, signal ? { signal } : {}, () => {
    signal?.throwIfAborted();
    return action();
  });
}

/** Technical storage transport; application owners retain journal identity,
 * admission, settlement and the required cancellation lifetime. */
export type RecoveryStorage = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, raw: string | null) => Promise<void>;
  remove: (key: string) => Promise<void>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
  lock: <T>(key: string, action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
}>;

/** Native browser storage and cryptography for durable command recovery.
 * Callers retain their own namespaces, lock lifetime and domain settlement.
 * Errors propagate; no fallback storage, digest or generated identity. */
export const browserRecoveryStorage = Object.freeze({
  read: async (key: string) => window.localStorage.getItem(key),
  write: async (key: string, raw: string | null) => {
    if (raw === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, raw);
  },
  remove: async (key: string) => { window.localStorage.removeItem(key); },
  digest: async (value: string) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  },
  randomUUID: () => crypto.randomUUID(),
});

type GenerationPort<T> = Readonly<{
  read: () => Promise<string | null>;
  write: (raw: string | null) => Promise<void>;
  capture: (raw: string | null) => T | null;
  encode: (value: T) => string;
  check: () => void;
  changed: () => Error;
  unconfirmed: () => Error;
}>;

type Generation<T> = Readonly<{
  attempt: T | null;
  confirm: (check?: () => void) => Promise<void>;
  replace: (next: T | null, check?: () => void) => Promise<void>;
}>;

type Visit = { kind: "idle" } | { kind: "active" } | { kind: "failed"; error: unknown } | { kind: "retired" };

/** One exclusive storage generation. Call inside the original storage lock
 * and await the entire visit, including any outstanding durable transition.
 * All observations and transitions share one admission lifetime. A caught
 * refusal cannot restore it; domain receipt proof is separate. */
export async function withLockedRecoveryGeneration<T, R>(
  port: GenerationPort<T>, action: (generation: Generation<T>) => Promise<R>,
): Promise<R> {
  port.check();
  let raw = await port.read();
  port.check();
  function capture(value: string | null) {
    if (value !== null && typeof value !== "string") throw port.changed();
    const admitted = port.capture(value);
    if (admitted === undefined || (value === null) !== (admitted === null)) throw port.changed();
    return admitted;
  }
  let attempt = capture(raw);
  port.check();
  let state: Visit = { kind: "idle" };
  let pending: Promise<void> | null = null;

  function fail(error: unknown) {
    if (state.kind === "idle" || state.kind === "active") state = { kind: "failed", error };
    return error;
  }
  function claim() {
    if (state.kind !== "idle") throw fail(port.changed());
    state = { kind: "active" };
  }
  function finish() {
    if (state.kind === "active") state = { kind: "idle" };
  }
  function assertActive() {
    if (state.kind !== "active") throw port.changed();
  }
  function admit(check?: () => void) {
    assertActive();
    port.check();
    assertActive();
    check?.();
    assertActive();
  }
  function refuse(error: unknown): Promise<never> {
    const rejected = Promise.reject(fail(error));
    void rejected.catch(() => undefined);
    return rejected;
  }
  function observe() {
    try {
      claim();
      admit();
      return attempt;
    } catch (error) {
      throw fail(error);
    } finally {
      finish();
    }
  }
  async function confirm(check?: () => void) {
    admit(check);
    const observed = await port.read();
    admit(check);
    if (observed !== raw) throw port.changed();
  }
  function transition(prepare: () => () => Promise<void>, check?: () => void): Promise<void> {
    let operation: () => Promise<void>;
    try {
      // Claim before any caller, serializer or storage callback, including
      // the synchronous observation path. No nested admission may succeed.
      claim();
      admit(check);
      operation = prepare();
      admit(check);
    } catch (error) {
      return refuse(error);
    }
    const tracked = Promise.resolve().then(async () => {
      try {
        admit(check);
        await operation();
      } catch (error) {
        throw fail(error);
      }
    }).finally(() => {
      pending = null;
      finish();
    });
    pending = tracked;
    void tracked.catch(() => undefined);
    return tracked;
  }
  const generation = Object.freeze<Generation<T>>({
    get attempt() { return observe(); },
    confirm: check => transition(() => () => confirm(check), check),
    replace(next, check) {
      return transition(() => {
        const successor = next === null ? null : port.encode(next);
        if (next !== null && typeof successor !== "string") throw port.changed();
        const admitted = capture(successor);
        return async () => {
          await confirm(check);
          admit(check);
          await port.write(successor);
          admit(check);
          const observed = await port.read();
          admit(check);
          if (observed !== successor) throw port.unconfirmed();
          raw = successor;
          attempt = admitted;
        };
      }, check);
    },
  });
  try {
    const result = await action(generation);
    const outcome = (): Visit => state;
    const completed = outcome();
    if (completed.kind === "failed") throw completed.error;
    if (completed.kind !== "idle" || pending !== null) throw port.changed();
    // Retire before final readback. Even reentry from a lifetime callback
    // cannot acquire the generation while the outer storage lock is held.
    state = { kind: "retired" };
    port.check();
    const final = await port.read();
    port.check();
    if (final !== raw) throw port.changed();
    return result;
  } finally {
    state = { kind: "retired" };
    if (pending !== null) await (pending as Promise<void>).catch(() => undefined);
  }
}

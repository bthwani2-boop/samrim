/** Recovery exclusion is local to the actual storage namespace and runtime.
 * Cancellation never releases a slot before an admitted durable effect settles. */
const nativeTails = new Map<string, Promise<void>>();

export async function withNativeRecoveryLock<T>(platform: string, key: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (platform !== "android" && platform !== "ios") throw new Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  const result = (nativeTails.get(key) ?? Promise.resolve()).then(() => {
    signal?.throwIfAborted();
    return action();
  });
  const tail = result.then(() => undefined, () => undefined);
  nativeTails.set(key, tail);
  void tail.then(() => { if (nativeTails.get(key) === tail) nativeTails.delete(key); });
  return result;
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

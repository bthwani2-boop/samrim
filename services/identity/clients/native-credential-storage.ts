import { readPersistentIdentityRole } from "./persistent-sessions.ts";
import { isIdentitySessionDenied } from "./sessions.ts";
import { IdentityClientError, isIdentityActorId, sessionExpiryMilliseconds } from "./transport.ts";

export type NativeIdentityStore = Readonly<{
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}>;

export type NativeCredentialSnapshot = Readonly<{
  marker: string | null;
  bearer: string | null;
  refresh: string | null;
  binding: string | null;
}>;

export function sameNativeCredentialSnapshot(left: NativeCredentialSnapshot, right: NativeCredentialSnapshot): boolean {
  return left.marker === right.marker && left.bearer === right.bearer &&
    left.refresh === right.refresh && left.binding === right.binding;
}

const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");

// One durable device-storage boundary for every native participant role.
// Callers serialize their own role lifecycle. SecureStore has no atomic
// multi-key CAS; observe the entire expected generation before and after
// each individual effect and stop on any conflicting or uncertain state.
export function createNativeCredentialStorage(store: NativeIdentityStore, role: "customer" | "merchant" | "captain") {
  const access = role === "customer" ? "bthwani.customer.synthetic-identity.v1" : `bthwani.${role}.synthetic-admission.v1`;
  const keys = { marker: access + ".pending.v1", bearer: access, refresh: access + ".refresh.v1", binding: access + ".binding.v1" } as const;
  async function read(): Promise<NativeCredentialSnapshot> {
    return Object.freeze({
      marker: await store.get(keys.marker), bearer: await store.get(keys.bearer),
      refresh: await store.get(keys.refresh), binding: await store.get(keys.binding),
    });
  }
  async function change(before: NativeCredentialSnapshot, field: keyof NativeCredentialSnapshot, value: string | null): Promise<NativeCredentialSnapshot> {
    if (!sameNativeCredentialSnapshot(before, await read())) throw unknown();
    if (before[field] === value) return before;
    const after = Object.freeze({ ...before, [field]: value });
    let failed = false, failure: unknown;
    try {
      if (value === null) await store.remove(keys[field]);
      else await store.put(keys[field], value);
    } catch (error) { failed = true; failure = error; }
    const observed = await read();
    if (sameNativeCredentialSnapshot(after, observed)) return observed;
    // A reported credential-write failure may be retained only when there
    // was no observed effect. Never reinterpret a changed generation.
    if (failed && value !== null && field !== "marker" && sameNativeCredentialSnapshot(before, observed)) throw failure;
    throw unknown();
  }
  async function clear(before: NativeCredentialSnapshot): Promise<void> {
    if (!before.marker) throw unknown();
    let expected = before;
    for (const field of ["refresh", "bearer", "binding", "marker"] as const) {
      expected = await change(expected, field, null);
    }
  }
  async function release(before: NativeCredentialSnapshot): Promise<NativeCredentialSnapshot> {
    if (!before.marker || !before.bearer || !before.refresh) throw unknown();
    return change(before, "marker", null);
  }
  // The native storage handoff is the same for every role. The only legacy
  // distinction is Captain's explicit recovery and verified unbound adoption.
  // Owner receipt verification is already part of readPersistentIdentityRole.
  async function renew(origin: string, initial: NativeCredentialSnapshot, actor: string | null,
    signal: AbortSignal, expiryNow: () => number,
    run: <T>(operation: () => Promise<T>) => Promise<T> = operation => operation(),
    busy: () => boolean = () => false,
    readRole: typeof readPersistentIdentityRole = readPersistentIdentityRole,
  ) {
    const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
    const active = () => {
      if (signal.aborted && role !== "captain") signal.throwIfAborted();
      if (signal.aborted || busy()) throw stale();
    };
    if (!initial.bearer || initial.marker || (actor !== null && !isIdentityActorId(actor)) ||
        (role !== "captain" && actor === null)) throw stale();
    let expected = initial;
    async function requireExpected() {
      active();
      if (!sameNativeCredentialSnapshot(expected, await read())) throw stale();
      active();
    }
    await run(requireExpected);
    try {
      const result = await readRole(origin, initial.bearer, initial.refresh, role, signal,
        () => run(async () => {
          await requireExpected();
          if (expected.marker) throw stale();
          expected = await change(expected, "marker", "refreshing");
          // Cancellation while the durable quarantine is being acknowledged
          // precedes dispatch. Preserve quarantine without sending rotation.
          await requireExpected();
        }),
        (issued, previous, rotated) => run(async () => {
          if (!sameNativeCredentialSnapshot(expected, await read()) || expected.bearer !== previous ||
              (rotated ? expected.marker !== "refreshing" : Boolean(expected.marker) || signal.aborted || busy())) return false;
          // An already-dispatched rotation must settle the exact received
          // pair even if its initiating view has disappeared.
          expected = await change(expected, "refresh", issued.refreshToken);
          if (rotated) {
            expected = await change(expected, "bearer", issued.accessToken);
            expected = await release(expected);
          }
          if (!sameNativeCredentialSnapshot(expected, await read())) throw unknown();
          return true;
        }), actor ?? undefined);
      return await run(async () => {
        await requireExpected();
        const expiresAt = sessionExpiryMilliseconds(result.session.sessionExpiresAt);
        const actorId = result.session.actorId;
        if (result.session.role !== role || !isIdentityActorId(actorId) || (actor !== null && actorId !== actor)) {
          throw role === "captain" ? new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED") : stale();
        }
        if (expected.marker || expected.bearer !== result.bearer || expiresAt === null || expiresAt <= expiryNow()) throw stale();
        if (expected.binding === null) {
          if (role !== "captain") throw stale();
          expected = await change(expected, "binding", JSON.stringify({ origin, actorId }));
        }
        await requireExpected();
        if (expiresAt <= expiryNow()) throw stale();
        return { kind: "ready" as const, session: Object.freeze({ ...result.session }), bearer: result.bearer, snapshot: expected };
      });
    } catch (error) {
      if (!isIdentitySessionDenied(error) || signal.aborted) throw error;
      return run(async () => {
        await requireExpected();
        if (role !== "captain" || !expected.marker) expected = await change(expected, "marker", "owner-denied");
        return { kind: "denied" as const, snapshot: expected };
      });
    }
  }
  return { read, change, clear, release, renew };
}

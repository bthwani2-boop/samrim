import { exactJsonKeys, parseJSONDocument } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityFamilyId, sessionExpiryMilliseconds, sessionFrom } from "./identity-evidence.ts";
import { IdentityClientError } from "./owner-response.ts";
import { readPersistentIdentityRole, revokePersistentIdentitySession } from "./persistent-sessions.ts";
import { confirmIdentityRevocation, isIdentitySessionContextChanged, isIdentitySessionContextLost, isIdentitySessionDenied, readVerifiedIdentitySession, revokeVerifiedIdentitySession } from "./sessions.ts";

export type NativeIdentityBinding = Readonly<{ origin: string; actorId: string; familyId?: string }>;

export function formatNativeIdentityBinding(origin: string, actorId: string, familyId: string): string | null {
  if (!origin || !isIdentityActorId(actorId) || !isIdentityFamilyId(familyId)) return null;
  return JSON.stringify({ origin, actorId, familyId });
}

// Older installed pairs can be upgraded only after Identity verifies their
// active bearer and returns its exact persistent family.
export function parseNativeIdentityBinding(raw: string, origin: string | null | undefined): NativeIdentityBinding | null {
  try {
    const document = parseJSONDocument(raw, "integer");
    if (document === null || typeof document !== "object" || Array.isArray(document)) return null;
    const value = document as Record<string, unknown>;
    const hasFamily = Object.hasOwn(value, "familyId");
    if ((!exactJsonKeys(value, ["origin", "actorId"]) && !exactJsonKeys(value, ["origin", "actorId", "familyId"])) ||
        typeof value.origin !== "string" || value.origin !== origin || !isIdentityActorId(value.actorId) ||
        (hasFamily && !isIdentityFamilyId(value.familyId))) return null;
    return { origin: value.origin, actorId: value.actorId,
      ...(hasFamily ? { familyId: value.familyId as string } : {}) };
  } catch {
    return null;
  }
}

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
const retirementOwner = Object.freeze({ readVerifiedIdentitySession, revokePersistentIdentitySession, revokeVerifiedIdentitySession });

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
    const binding = initial.binding === null ? null : parseNativeIdentityBinding(initial.binding, origin);
    if (initial.binding !== null && !binding) throw stale();
    let expected = initial;
    async function requireExpected() {
      active();
      if (!sameNativeCredentialSnapshot(expected, await read())) throw stale();
      active();
    }
    await run(requireExpected);
    try {
      const result = await readRole(origin, initial.bearer, initial.refresh, role, signal,
        context => run(async () => {
          await requireExpected();
          if (expected.marker) throw stale();
          expected = await change(expected, "marker", "refreshing");
          expected = await change(expected, "binding", JSON.stringify({ origin, actorId: context.actorId, familyId: context.familyId }));
          // Cancellation while the durable quarantine is being acknowledged
          // precedes dispatch. Preserve quarantine without sending rotation.
          await requireExpected();
        }),
        (issued, previous, rotated) => run(async () => {
          if (!sameNativeCredentialSnapshot(expected, await read()) || expected.bearer !== previous ||
              issued.role !== role || !isIdentityFamilyId(issued.familyId) ||
              (binding && issued.actorId !== binding.actorId) ||
              (rotated ? expected.marker !== "refreshing" : Boolean(expected.marker) || signal.aborted || busy())) return false;
          // An already-dispatched rotation must settle the exact received
          // pair even if its initiating view has disappeared.
          if (!expected.marker) expected = await change(expected, "marker", "refreshing");
          expected = await change(expected, "binding", JSON.stringify({ origin, actorId: issued.actorId, familyId: issued.familyId }));
          expected = await change(expected, "refresh", issued.refreshToken);
          if (rotated) expected = await change(expected, "bearer", issued.accessToken);
          expected = await release(expected);
          if (!sameNativeCredentialSnapshot(expected, await read())) throw unknown();
          return true;
        }), actor ?? undefined, binding?.familyId);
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
        }
        const familyId = result.session.familyId;
        if (!isIdentityFamilyId(familyId) || (binding?.familyId !== undefined && binding.familyId !== familyId)) throw stale();
        if (!binding || binding.familyId !== familyId) {
          expected = await change(expected, "binding", JSON.stringify({ origin, actorId, familyId }));
        }
        await requireExpected();
        if (expiresAt <= expiryNow()) throw stale();
        return { kind: "ready" as const, session: sessionFrom(result.session, expiryNow), bearer: result.bearer, snapshot: expected };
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
  // Installed retirement owns the sequence of owner verification, family
  // revocation, any independently necessary bearer revocation and deletion.
  // Captain's legacy unbound pair and explicit recovery retain their
  // contracted semantics; Customer/Merchant use the bound persistent pair.
  async function retire(origin: string, saved: NativeCredentialSnapshot, actor: string | null,
    scope: Readonly<{ kind: "bound"; actorId: string } | { kind: "installed"; receivedRefresh?: string | null }>,
    signal: AbortSignal,
    owner = retirementOwner,
  ): Promise<void> {
    const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
    const changed = () => new IdentityClientError(409, role === "captain" ? "CAPTAIN_CONTEXT_CHANGED" :
      role === "customer" ? "CUSTOMER_CONTEXT_CHANGED" : "MERCHANT_CONTEXT_CHANGED");
    async function guard() {
      if (!saved.marker || !sameNativeCredentialSnapshot(saved, await read())) throw role === "captain" ? unknown() : stale();
      if (signal.aborted && role === "captain") throw unknown();
      signal.throwIfAborted();
    }
    await guard();
    if ((actor !== null && !isIdentityActorId(actor)) ||
        (scope.kind === "bound" && (!isIdentityActorId(scope.actorId) || (actor !== null && actor !== scope.actorId)))) throw changed();
    const binding = saved.binding === null ? null : parseNativeIdentityBinding(saved.binding, origin);
    if (saved.binding !== null && (!binding || (actor !== null && binding.actorId !== actor) ||
        (scope.kind === "bound" && binding.actorId !== scope.actorId))) throw changed();
    if (role !== "captain" && (scope.kind !== "installed" || ((saved.bearer || saved.refresh) && actor === null))) throw stale();

    let active = false;
    let current: Awaited<ReturnType<typeof readVerifiedIdentitySession>> | null = null;
    // The bound Captain entry has just checked its bearer before admitting
    // the exact quarantine marker. All installed bound pairs revalidate here.
    if (saved.bearer) {
      try {
        current = await owner.readVerifiedIdentitySession(origin, saved.bearer, signal);
        if (current.role !== role || (actor !== null && current.actorId !== actor) ||
            (saved.refresh !== null && !isIdentityFamilyId(current.familyId)) ||
            (binding?.familyId !== undefined && current.familyId !== binding.familyId)) throw role === "captain" ? changed() : stale();
        active = true;
      } catch (error) {
        if (!isIdentitySessionDenied(error)) throw error;
      }
    }
    await guard();
    // A definitive refusal of old access proves no refresh-family binding.
    // Retire only this quarantined local generation without using its refresh.
    if (scope.kind === "installed" && saved.bearer && saved.refresh && binding && !binding.familyId && !current) {
      await clear(saved);
      return;
    }
    const received = scope.kind === "installed" ? scope.receivedRefresh : null;
    if (received && saved.refresh && received !== saved.refresh) throw stale();
    const refresh = saved.refresh ?? received;
    let familyEnded = false;
    if (refresh) {
      const expectedActor = scope.kind === "bound" ? scope.actorId : actor ?? current?.actorId ?? binding?.actorId ?? null;
      const familyId = binding?.familyId ?? current?.familyId;
      if (expectedActor === null || !isIdentityFamilyId(familyId)) {
        throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
      }
      try {
        await owner.revokePersistentIdentitySession(origin, refresh,
          { actorId: expectedActor, role, familyId }, signal);
        familyEnded = true;
      } catch (error) {
        if ((role === "captain" && scope.kind === "bound" && isIdentitySessionContextLost(error)) ||
            (role !== "captain" && isIdentitySessionContextChanged(error))) throw changed();
        if (!isIdentitySessionDenied(error)) throw error;
      }
    }
    const revokeAccess = role === "captain"
      ? scope.kind === "bound" || saved.marker !== "owner-denied"
      : !familyEnded && active;
    const bearer = saved.bearer;
    if (bearer && revokeAccess) {
      await guard();
      await confirmIdentityRevocation(() => owner.revokeVerifiedIdentitySession(origin, bearer, signal));
    }
    await guard();
    await clear(saved);
  }
  // Entry recovery belongs to the same durable storage owner as retirement.
  // Unknown actor credentials cannot authorize implicit remote revocation.
  async function recover(origin: string, saved: NativeCredentialSnapshot, actor: string | null,
    signal: AbortSignal, owner = retirementOwner,
  ): Promise<boolean> {
    signal.throwIfAborted();
    if (!sameNativeCredentialSnapshot(saved, await read())) throw unknown();
    signal.throwIfAborted();
    if (!saved.marker && !saved.bearer && !saved.refresh && !saved.binding) return true;
    if (saved.marker !== null && !["issuing", "in-flight", "refreshing", "sign-out", "owner-denied"].includes(saved.marker)) return false;
    if (saved.binding !== null && actor === null) return false;
    const quarantined = saved.marker ? saved : await change(saved, "marker", "sign-out");
    // A legacy unbound pair is not proof of a remote actor or family.
    // Abandon only this exact local generation; do not send its secrets
    // or claim that a remote family was revoked. A new login is independent.
    if (actor === null) {
      signal.throwIfAborted();
      await clear(quarantined);
    } else {
      await retire(origin, quarantined, actor, { kind: "installed" }, signal, owner);
    }
    return true;
  }
  return { read, change, clear, release, renew, retire, recover };
}

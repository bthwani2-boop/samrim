import {
  establishPersistentIdentitySession, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential, issueCustomerPhoneChallenge,
  readPersistentIdentityRole, readVerifiedIdentitySession, revokePersistentIdentitySession,
  revokeVerifiedIdentitySession, type VerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";

type Store = Readonly<{
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}>;
type Binding = Readonly<{ origin: string; actorId: string }>;
type Current = Awaited<ReturnType<typeof readPersistentIdentityRole>>;
const accessKey = "bthwani.customer.synthetic-identity.v1";
const refreshKey = accessKey + ".refresh.v1";
const pendingKey = accessKey + ".pending.v1";
const bindingKey = accessKey + ".binding.v1";
const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
const signOutRequired = () => new IdentityClientError(409, "SIGN_OUT_REQUIRED");
const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
const denied = (cause: unknown) => cause instanceof IdentityClientError && cause.status === 401;

export function isolatedCustomerNativeOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return ["http:", "https:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1", "10.0.2.2"].includes(url.hostname) &&
      Boolean(url.port) && raw === url.origin ? raw : null;
  } catch { return null; }
}

// Device credential handoff is app-owned; session verification and rotation are Identity-owned.
export function createCustomerNativeSession(store: Store, rawOrigin: string | null) {
  const configuredOrigin = isolatedCustomerNativeOrigin(rawOrigin ?? undefined);
  let tail: Promise<void> = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  function owner(): string {
    if (!configuredOrigin) throw unavailable();
    return configuredOrigin;
  }
  async function snapshot() {
    const [access, refresh, pending, raw] = await Promise.all([
      store.get(accessKey), store.get(refreshKey), store.get(pendingKey), store.get(bindingKey),
    ]);
    let binding: Binding | null = null;
    if (raw !== null) {
      try {
        const value = JSON.parse(raw) as Partial<Binding> | null;
        if (value && Object.keys(value).length === 2 && typeof value.origin === "string" &&
          value.origin === configuredOrigin && isIdentityActorId(value.actorId)) {
          binding = { origin: value.origin, actorId: value.actorId };
        }
      } catch { /* Preserve unrecognized stored state; never send it to another owner. */ }
    }
    if (raw !== null && !binding) throw unavailable();
    if ((access !== null || refresh !== null) && (!binding ||
      (access !== null && !isIdentityCredential(access)) || (refresh !== null && !isIdentityCredential(refresh)))) {
      throw unavailable();
    }
    if (pending !== null && !["issuing", "refreshing", "sign-out", "owner-denied"].includes(pending)) throw signOutRequired();
    return { access, refresh, pending, binding };
  }
  async function confirm(action: () => Promise<void>) {
    try { await action(); } catch (cause) { if (!denied(cause)) throw cause; }
  }
  async function mark(marker: "issuing" | "refreshing" | "sign-out" | "owner-denied") {
    await store.put(pendingKey, marker).catch(() => undefined);
    if (await store.get(pendingKey) !== marker) throw unknown();
  }
  async function removeConfirmed(key: string) {
    await store.remove(key).catch(() => undefined);
    if (await store.get(key) !== null) throw unknown();
  }
  async function clear() {
    // Keep the owner binding and recovery marker until credentials are gone.
    await removeConfirmed(refreshKey);
    await removeConfirmed(accessKey);
    await removeConfirmed(bindingKey);
    await removeConfirmed(pendingKey);
  }
  async function release(access: string, refresh: string, actor: string, marker: "issuing" | "refreshing") {
    const saved = await snapshot();
    if (saved.pending !== marker || saved.access !== access || saved.refresh !== refresh ||
        saved.binding?.actorId !== actor) throw unknown();
    await removeConfirmed(pendingKey);
  }
  function sameCredentials(before: Awaited<ReturnType<typeof snapshot>>, after: Awaited<ReturnType<typeof snapshot>>) {
    return before.access === after.access && before.refresh === after.refresh &&
      before.binding?.actorId === after.binding?.actorId && before.binding?.origin === after.binding?.origin;
  }
  async function recover(signal: AbortSignal, logout?: Awaited<ReturnType<typeof snapshot>>) {
    const saved = await snapshot();
    if (logout && (saved.pending !== "sign-out" || !sameCredentials(logout, saved))) throw stale();
    if (!saved.pending) return;
    signal.throwIfAborted();
    const { access, refresh, binding } = saved;
    let active = false;
    if (access) {
      try {
        const verified = await readVerifiedIdentitySession(owner(), access, signal);
        if (verified.role !== "customer" || verified.actorId !== binding?.actorId) throw stale();
        active = true;
      } catch (error) {
        if (!denied(error)) throw error;
      }
    }
    if (saved.pending === "sign-out") {
      let ended = false;
      if (refresh && binding) {
        try {
          await revokePersistentIdentitySession(owner(), refresh, signal, { actorId: binding.actorId, role: "customer" });
          ended = true;
        } catch (cause) {
          if (cause instanceof IdentityClientError && cause.code === "SESSION_CONTEXT_CHANGED") {
            throw new IdentityClientError(409, "CUSTOMER_CONTEXT_CHANGED");
          }
          if (!denied(cause)) throw cause;
        }
      }
      if (!ended && active && access) await confirm(() => revokeVerifiedIdentitySession(owner(), access, signal));
    } else {
      if (refresh) await confirm(() => revokePersistentIdentitySession(owner(), refresh, signal));
      if (access) await confirm(() => revokeVerifiedIdentitySession(owner(), access, signal));
    }
    signal.throwIfAborted();
    await clear();
  }
  async function readCurrent(signal: AbortSignal): Promise<Current | null> {
    signal.throwIfAborted();
    await recover(signal);
    const saved = await snapshot();
    if (!saved.access && !saved.refresh) return null;
    if (!saved.access || !saved.binding || !saved.refresh) throw signOutRequired();
    const actor = saved.binding.actorId;
    try {
      const result = await readPersistentIdentityRole(owner(), saved.access, saved.refresh, "customer", signal,
        async () => {
          signal.throwIfAborted();
          const before = await snapshot();
          if (before.pending || before.access !== saved.access || before.refresh !== saved.refresh ||
              before.binding?.actorId !== actor) throw stale();
          await mark("refreshing");
        },
        async (issued, previous, rotated) => {
          const now = await snapshot();
          if (now.access !== previous || now.refresh !== saved.refresh || now.binding?.actorId !== actor ||
            (rotated ? now.pending !== "refreshing" : Boolean(now.pending) || signal.aborted)) return false;
          // Rotation after access expiry must not change the device's bound actor.
          const verified = await readVerifiedIdentitySession(owner(), issued.accessToken);
          if (verified.role !== "customer" || verified.actorId !== actor) return false;
          await store.put(refreshKey, issued.refreshToken);
          if (rotated) {
            await store.put(accessKey, issued.accessToken);
            await release(issued.accessToken, issued.refreshToken, actor, "refreshing");
          }
          return true;
        }, actor);
      signal.throwIfAborted();
      const final = await snapshot();
      signal.throwIfAborted();
      const expiresAt = identitySessionExpiryMilliseconds(result.session.sessionExpiresAt);
      if (expiresAt === null || expiresAt <= Date.now() ||
        result.session.role !== "customer" || result.session.actorId !== actor ||
        final.pending || final.access !== result.bearer || final.binding?.actorId !== actor) throw stale();
      return result;
    } catch (cause) {
      if (!denied(cause) || signal.aborted) throw cause;
      await mark("owner-denied");
      await recover(signal);
      return null;
    }
  }

  async function read(signal: AbortSignal) {
    if (!configuredOrigin) return { enabled: false, session: null };
    return serial(async () => ({ enabled: true, session: (await readCurrent(signal))?.session ?? null }));
  }
  async function requestCode(phone: string, signal: AbortSignal) {
    return serial(async () => {
      owner();
      await recover(signal);
      const saved = await snapshot();
      if (saved.access || saved.refresh) throw signOutRequired();
      return issueCustomerPhoneChallenge(owner(), phone, signal);
    });
  }
  async function verify(ticket: string, code: string, signal: AbortSignal): Promise<VerifiedIdentitySession> {
    return serial(async () => {
      owner();
      await recover(signal);
      const saved = await snapshot();
      if (saved.access || saved.refresh) throw signOutRequired();
      signal.throwIfAborted();
      await mark("issuing");
      let bearer: string | undefined;
      let refresh: string | undefined;
      let binding: Binding | undefined;
      try {
        const issued = await verifyCustomerPhoneChallenge(owner(), ticket, code, signal);
        bearer = issued.accessToken;
        const verified = await readVerifiedIdentitySession(owner(), bearer, signal);
        if (verified.role !== "customer") throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        binding = { origin: owner(), actorId: verified.actorId };
        const grant = await establishPersistentIdentitySession(owner(), bearer, signal);
        refresh = grant.refreshToken;
        signal.throwIfAborted();
        await store.put(bindingKey, JSON.stringify(binding));
        await store.put(accessKey, bearer);
        await store.put(refreshKey, refresh);
        signal.throwIfAborted();
        if (Date.parse(verified.sessionExpiresAt) <= Date.now()) throw stale();
        await release(bearer, refresh, verified.actorId, "issuing");
        signal.throwIfAborted();
        return verified;
      } catch (cause) {
        // Preserve quarantine and any received family when cleanup is uncertain.
        // Never retry an OTP automatically.
        const receivedAccess = bearer;
        const receivedRefresh = refresh;
        let confirmed = true;
        try {
          if (receivedRefresh) await confirm(() => revokePersistentIdentitySession(owner(), receivedRefresh, AbortSignal.timeout(2000)));
          if (receivedAccess) await confirm(() => revokeVerifiedIdentitySession(owner(), receivedAccess, AbortSignal.timeout(2000)));
        } catch { confirmed = false; }
        if (confirmed && receivedAccess) await clear();
        else if (binding && receivedAccess) {
          await mark("issuing");
          await store.put(bindingKey, JSON.stringify(binding));
          await store.put(accessKey, receivedAccess);
          if (receivedRefresh) await store.put(refreshKey, receivedRefresh);
        }
        throw cause;
      }
    });
  }
  async function signOut(signal: AbortSignal, expectedActorId: string) {
    return serial(async () => {
      owner();
      const changed = () => new IdentityClientError(409, "CUSTOMER_CONTEXT_CHANGED");
      if (!isIdentityActorId(expectedActorId)) throw changed();
      signal.throwIfAborted();
      const saved = await snapshot();
      if (!saved.access && !saved.refresh && !saved.pending && !saved.binding) return;
      if (saved.binding?.actorId !== expectedActorId || (!saved.access && !saved.refresh)) throw changed();
      // The binding is an expectation, not an authenticated principal.
      // A live access must agree; otherwise the owner's scoped refresh
      // revocation can safely end the installed family without rotation.
      if (saved.access) {
        try {
          const verified = await readVerifiedIdentitySession(owner(), saved.access, signal);
          if (verified.role !== "customer" || verified.actorId !== expectedActorId) throw changed();
        } catch (cause) { if (!denied(cause) || !saved.refresh) throw cause; }
      }
      const before = await snapshot();
      if (!sameCredentials(saved, before) || saved.pending !== before.pending) throw changed();
      signal.throwIfAborted();
      await mark("sign-out");
      await recover(signal, before);
    });
  }
  async function withRead<T extends { actorId: string }>(
    signal: AbortSignal, readOwner: (bearer: string) => Promise<T>, expectedActorId?: string,
  ): Promise<{ kind: "ready"; value: T; expiresAt: number } | { kind: "signed-out" | "unavailable" }> {
    if (!configuredOrigin || (expectedActorId !== undefined && !isIdentityActorId(expectedActorId))) {
      return { kind: "unavailable" };
    }
    const before = await serial(() => readCurrent(signal));
    if (!before || (expectedActorId !== undefined && before.session.actorId !== expectedActorId)) {
      return { kind: "signed-out" };
    }
    signal.throwIfAborted();
    const initialExpiry = identitySessionExpiryMilliseconds(before.session.sessionExpiresAt);
    if (initialExpiry === null || initialExpiry <= Date.now()) throw stale();
    // Preserve the owner error (including an unconfirmed mutation) until the
    // native Identity boundary has independently reverified the session.
    let outcome: { kind: "value"; value: T } | { kind: "error"; error: unknown };
    try {
      outcome = { kind: "value", value: await readOwner(before.bearer) };
    } catch (error) {
      outcome = { kind: "error", error };
    }
    signal.throwIfAborted();
    const after = await serial(() => readCurrent(signal));
    signal.throwIfAborted();
    if (!after || after.session.actorId !== before.session.actorId) return { kind: "signed-out" };
    const latestExpiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
    if (latestExpiry === null) return { kind: "unavailable" };
    const expiresAt = Math.min(initialExpiry, latestExpiry);
    if (after.bearer !== before.bearer || !(expiresAt > Date.now())) return { kind: "unavailable" };
    if (outcome.kind === "error") throw outcome.error;
    if (outcome.value.actorId !== before.session.actorId) return { kind: "unavailable" };
    return { kind: "ready", value: outcome.value, expiresAt };
  }
  return { read, requestCode, verify, signOut, withRead };
}

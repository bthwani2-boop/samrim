import {
  establishPersistentIdentitySession, IdentityClientError, issueCustomerPhoneChallenge,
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
          value.origin === configuredOrigin && typeof value.actorId === "string" && value.actorId.length > 0) {
          binding = { origin: value.origin, actorId: value.actorId };
        }
      } catch { /* Preserve unrecognized stored state; never send it to another owner. */ }
    }
    if ((access || refresh) && !binding) throw unavailable();
    return { access, refresh, pending, binding };
  }
  async function confirm(action: () => Promise<void>) {
    try { await action(); } catch (cause) { if (!denied(cause)) throw cause; }
  }
  async function clear() {
    await store.remove(refreshKey);
    await store.remove(accessKey);
    await store.remove(bindingKey);
    await store.remove(pendingKey);
  }
  async function recover(signal: AbortSignal) {
    const saved = await snapshot();
    if (!saved.pending) return;
    signal.throwIfAborted();
    const { access, refresh } = saved;
    if (refresh) await confirm(() => revokePersistentIdentitySession(owner(), refresh, signal));
    if (access) await confirm(() => revokeVerifiedIdentitySession(owner(), access, signal));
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
          await store.put(pendingKey, "refreshing");
        },
        async (issued, previous, rotated) => {
          const now = await snapshot();
          if (now.access !== previous || now.binding?.actorId !== actor ||
            (rotated ? now.pending !== "refreshing" : Boolean(now.pending) || signal.aborted)) return false;
          // Rotation after access expiry must not change the device's bound actor.
          const verified = await readVerifiedIdentitySession(owner(), issued.accessToken);
          if (verified.role !== "customer" || verified.actorId !== actor) return false;
          await store.put(refreshKey, issued.refreshToken);
          if (rotated) {
            await store.put(accessKey, issued.accessToken);
            await store.remove(pendingKey);
          }
          return true;
        });
      signal.throwIfAborted();
      const final = await snapshot();
      if (result.session.role !== "customer" || result.session.actorId !== actor ||
        final.pending || final.access !== result.bearer || final.binding?.actorId !== actor) throw stale();
      return result;
    } catch (cause) {
      if (!denied(cause) || signal.aborted) throw cause;
      await store.put(pendingKey, "owner-denied");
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
      await store.put(pendingKey, "issuing");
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
        await store.remove(pendingKey);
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
          await store.put(pendingKey, "issuing");
          await store.put(bindingKey, JSON.stringify(binding));
          await store.put(accessKey, receivedAccess);
          if (receivedRefresh) await store.put(refreshKey, receivedRefresh);
        }
        throw cause;
      }
    });
  }
  async function signOut(signal: AbortSignal) {
    return serial(async () => {
      owner();
      const saved = await snapshot();
      if (saved.access || saved.refresh || saved.pending) {
        await store.put(pendingKey, "sign-out");
        await recover(signal);
      }
    });
  }
  async function withRead<T extends { actorId: string }>(
    signal: AbortSignal, readOwner: (bearer: string) => Promise<T>, expectedActorId?: string,
  ): Promise<{ kind: "ready"; value: T; expiresAt: number } | { kind: "signed-out" | "unavailable" }> {
    if (!configuredOrigin) return { kind: "unavailable" };
    const before = await serial(() => readCurrent(signal));
    if (!before || (expectedActorId !== undefined && before.session.actorId !== expectedActorId)) return { kind: "signed-out" };
    signal.throwIfAborted();
    const value = await readOwner(before.bearer);
    const after = await serial(() => readCurrent(signal));
    signal.throwIfAborted();
    if (!after || after.bearer !== before.bearer || after.session.actorId !== before.session.actorId ||
      value.actorId !== before.session.actorId) return { kind: "signed-out" };
    const expiresAt = Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt));
    return expiresAt > Date.now() ? { kind: "ready", value, expiresAt } : { kind: "signed-out" };
  }
  return { read, requestCode, verify, signOut, withRead };
}

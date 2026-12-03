import type * as DshSdk from "@bthwani/dsh";
import { type CaptainStanding, CaptainStandingError } from "@bthwani/dsh";
import type * as IdentitySdk from "@bthwani/identity";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";

type Binding = Readonly<{
  platform: string;
  identityOrigin: string;
  dshOrigin: string;
  identity: Pick<typeof IdentitySdk,
    "admitCurrentCustomerAsCaptain" | "establishPersistentIdentitySession" |
    "issueCustomerPhoneChallenge" | "readPersistentIdentityRole" | "readVerifiedIdentitySession" |
    "resumeCurrentCustomerCaptainSession" | "revokePersistentIdentitySession" |
    "revokeVerifiedIdentitySession" | "verifyCustomerPhoneChallenge">;
  dsh: Pick<typeof DshSdk, "readApprovedCaptainStanding" | "readCaptainApplication" | "requestCaptainApplication">;
  secureStorage: Readonly<{
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  }>;
}>;

// Preserve installed-device storage identifiers for recovery.
const accessKey = "bthwani.captain.synthetic-admission.v1";
const refreshKey = accessKey + ".refresh.v1";
const pendingKey = accessKey + ".pending.v1";

type Marker = "in-flight" | "refreshing" | "sign-out" | "owner-denied";
type Current = Awaited<ReturnType<typeof IdentitySdk.readPersistentIdentityRole>>;
type CaptainAdmissionState = Readonly<{
  enabled: boolean;
  standingReady: boolean;
  recoveryRequired: boolean;
  session: VerifiedIdentitySession | null;
  standing?: CaptainStanding;
}>;
type CaptainVerifiedResult = Readonly<
  { state: "pending" } | { state: "approved"; session: VerifiedIdentitySession }
>;

// Each bound admission owner owns its queues and credential handoff. The native
// entry supplies the original SDKs and platform storage; no ambient test state.
export function createCaptainAdmission(binding: Binding) {
  const { platform, identityOrigin, dshOrigin, identity, dsh, secureStorage } = binding;
  const {
    admitCurrentCustomerAsCaptain, establishPersistentIdentitySession,
    issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
    resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
    revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
  } = identity;
  const { readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication } = dsh;
  const get = (key: string) => secureStorage.get(key);
  const put = (key: string, value: string) => secureStorage.put(key, value);
  const remove = (key: string) => secureStorage.remove(key);
  const mark = (state: Marker) => put(pendingKey, state);
  const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
  const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
  const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
  const signOutRequired = () => new IdentityClientError(409, "SIGN_OUT_REQUIRED");
  const revoked = (error: unknown) =>
    error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED";
  const guest = (enabled: boolean, standingReady: boolean, recoveryRequired: boolean): CaptainAdmissionState =>
    ({ enabled, standingReady, recoveryRequired, session: null });

  function configured(): boolean {
    return platform !== "web" && Boolean(identityOrigin);
  }
  function requireOwners(): void {
    if (!configured() || !dshOrigin) throw unavailable();
  }
  function checkActive(signal: AbortSignal): void {
    if (signal.aborted) throw unknown();
  }

  // Separate queues: a sign-out cannot wait for a stalled DSH read. Its durable
  // marker and the final storage readback reject late owner replies.
  function serialQueue() {
    let tail: Promise<void> = Promise.resolve();
    return {
      run<T>(operation: () => Promise<T>): Promise<T> {
        const result = tail.then(operation);
        tail = result.then(() => undefined, () => undefined);
        return result;
      },
      idle: () => tail,
    };
  }
  const storage = serialQueue();
  const identityReads = serialQueue();
  let admissionBusy = false;

  // The storage queue owns this classification. Any surviving credential or
  // marker blocks fresh admission until the installed context is retired.
  async function hasLocalCredentials(): Promise<boolean> {
    return Boolean(await get(pendingKey) || await get(accessKey) || await get(refreshKey));
  }

  async function entryGuest(standingReady: boolean): Promise<CaptainAdmissionState> {
    return storage.run(async () => guest(true, standingReady, await hasLocalCredentials()));
  }

  async function confirmedRevocation(action: () => Promise<void>): Promise<void> {
    try { await action(); }
    catch (error) { if (!revoked(error)) throw error; }
  }

  // Caller holds storage queue. Do not release quarantine until owner
  // revocation and local removal are confirmed for both credentials.
  async function recoverQuarantine(signal: AbortSignal, strict = false, receivedRefresh: string | null = null): Promise<boolean> {
    const marker = await get(pendingKey);
    if (!marker) return false;
    try {
      checkActive(signal);
      const bearer = await get(accessKey);
      const savedRefresh = await get(refreshKey);
      if (receivedRefresh && savedRefresh && receivedRefresh !== savedRefresh) throw stale();
      // An issued receipt can still be known to the caller when its secure
      // storage write failed before persistence. Revoke it explicitly.
      const refresh = savedRefresh ?? receivedRefresh;
      if (refresh) {
        await confirmedRevocation(() => revokePersistentIdentitySession(identityOrigin, refresh, signal));
      }
      if (bearer && marker !== "owner-denied") {
        await confirmedRevocation(() => revokeVerifiedIdentitySession(identityOrigin, bearer, signal));
      }
      checkActive(signal);
      if (savedRefresh) await remove(refreshKey);
      if (bearer) await remove(accessKey);
      await remove(pendingKey);
    } catch (error) {
      if (strict) throw error;
    }
    return true;
  }

  // Cleanup must remain bounded even when the original UI request is cancelled.
  async function boundedCleanup(operation: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    const controller = new AbortController();
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });
    const timer = setTimeout(() => { controller.abort(); finish(); }, 2000);
    try {
      await Promise.race([operation(controller.signal).catch(() => undefined), ended]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function currentCredential(signal: AbortSignal): Promise<Current | null> {
    return identityReads.run(async () => {
      if (signal.aborted || admissionBusy) return null;
      const saved = await storage.run(async () => {
        if (admissionBusy || await get(pendingKey)) return null;
        const bearer = await get(accessKey);
        return bearer ? { bearer, refresh: await get(refreshKey) } : null;
      });
      if (!saved) return null;
      try {
        const result = await readPersistentIdentityRole(
          identityOrigin, saved.bearer, saved.refresh, "captain", signal,
          () => storage.run(async () => {
            if (signal.aborted || await get(pendingKey) || await get(accessKey) !== saved.bearer) throw stale();
            await mark("refreshing");
          }),
          (issued, previous, rotated) => storage.run(async () => {
            const marker = await get(pendingKey);
            if (await get(accessKey) !== previous ||
                (rotated ? marker !== "refreshing" : Boolean(marker) || signal.aborted)) return false;
            await put(refreshKey, issued.refreshToken);
            if (rotated) {
              await put(accessKey, issued.accessToken);
              await releaseCredentialHandoff(issued.accessToken, issued.refreshToken, "refreshing");
            }
            return true;
          }),
        );
        if (result.session.role !== "captain") throw new IdentityClientError(403, "FORBIDDEN");
        return result;
      } catch (error) {
        if (!revoked(error) || signal.aborted) throw error;
        await storage.run(async () => {
          if (await get(accessKey) !== saved.bearer) return;
          // A passive read does not authorize unbound retirement of stored
          // credentials. Present explicit recovery at the entry boundary.
          if (!await get(pendingKey)) await mark("owner-denied");
        });
        return null;
      }
    });
  }

  async function readCaptainAdmission(signal: AbortSignal): Promise<CaptainAdmissionState> {
    if (!configured()) return guest(false, false, false);
    if (!dshOrigin) return entryGuest(false);
    const current = await currentCredential(signal);
    if (!current || signal.aborted) return entryGuest(true);

    const { bearer, session } = current;
    const initialExpiry = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    if (initialExpiry === null || initialExpiry <= Date.now()) throw stale();
    const standing = await readApprovedCaptainStanding(dshOrigin, bearer, "captain", session.actorId, signal);

    // DSH's standing is not a fresh Identity receipt. Revalidate the same
    // bearer after the peer request without rotating or enrolling credentials.
    const latest = await readVerifiedIdentitySession(identityOrigin, bearer, signal);
    if (latest.role !== "captain" || latest.actorId !== session.actorId) throw stale();
    const latestExpiry = identitySessionExpiryMilliseconds(latest.sessionExpiresAt);
    if (latestExpiry === null) throw stale();
    const verified = latestExpiry < initialExpiry ? latest : session;
    const expiry = Math.min(initialExpiry, latestExpiry);

    return storage.run(async () => {
      const marker = await get(pendingKey);
      const installedBearer = await get(accessKey);
      const stillCurrent = !signal.aborted && !admissionBusy &&
        !marker && installedBearer === bearer && expiry > Date.now();
      return stillCurrent
        ? { enabled: true, standingReady: true, recoveryRequired: false, session: verified, standing }
        : guest(true, true, await hasLocalCredentials());
    });
  }

  async function requestCaptainPhoneCode(phone: string, signal: AbortSignal): Promise<string> {
    requireOwners();
    return issueCustomerPhoneChallenge(identityOrigin, phone, signal);
  }

  async function currentApplication(bearer: string, actorId: string, signal: AbortSignal): Promise<"PENDING" | "APPROVED"> {
    try {
      await readApprovedCaptainStanding(dshOrigin, bearer, "customer", actorId, signal);
      return "APPROVED";
    } catch (error) {
      if (!(error instanceof CaptainStandingError && error.code === "CAPTAIN_NOT_ELIGIBLE")) throw error;
    }
    try {
      return await requestCaptainApplication(dshOrigin, bearer, actorId, signal);
    } catch (error) {
      if (!(error instanceof CaptainStandingError && error.code === "OPERATION_RESULT_UNKNOWN") || signal.aborted) throw error;
      try {
        return await readCaptainApplication(dshOrigin, bearer, actorId, signal);
      } catch (readError) {
        if (readError instanceof CaptainStandingError && readError.code === "CAPTAIN_NOT_ELIGIBLE") throw readError;
        throw error;
      }
    }
  }

  async function issueCaptain(bearer: string, signal: AbortSignal) {
    try {
      return await admitCurrentCustomerAsCaptain(identityOrigin, bearer, signal);
    } catch (error) {
      // Identity returns this conflict before issuing a credential. Only that
      // definitive response admits reentry, which revokes prior role sessions.
      // A lost or malformed receipt cannot establish that precondition.
      if (signal.aborted || !(error instanceof IdentityClientError) ||
          error.status !== 409 || error.code !== "ALREADY_PROVISIONED") throw error;
      return resumeCurrentCustomerCaptainSession(identityOrigin, bearer, signal);
    }
  }

  // Caller holds storage queue. Access and refresh remain quarantined until
  // their exact values and the absence of the marker are read back. Losing an
  // acknowledgement is not evidence of either success or failure.
  async function releaseCredentialHandoff(bearer: string, refresh: string, marker: Marker): Promise<void> {
    if (await get(pendingKey) !== marker || await get(accessKey) !== bearer ||
        await get(refreshKey) !== refresh) throw unknown();
    await remove(pendingKey).catch(() => undefined);
    if (await get(pendingKey) !== null) throw unknown();
  }

  async function commitAdmission(bearer: string, refresh: string, signal: AbortSignal): Promise<void> {
    await storage.run(async () => {
      checkActive(signal);
      if (await get(accessKey) || await get(refreshKey) || await get(pendingKey)) throw signOutRequired();
      try {
        await mark("in-flight");
        await put(accessKey, bearer);
        checkActive(signal);
        await put(refreshKey, refresh);
        checkActive(signal);
        await releaseCredentialHandoff(bearer, refresh, "in-flight");
      } catch {
        // Identity already issued a session; storage failure is not a
        // definitive rejection of that owner operation.
        throw unknown();
      }
    });
  }

  async function abandonCaptain(bearer: string, refresh: string | null): Promise<void> {
    const persisted = await storage.run(async () => {
      if (await get(accessKey) !== bearer) return false;
      // A lost release acknowledgement/readback may leave credentials without
      // their marker. Quarantine the exact abandoned bearer before cleanup.
      if (!await get(pendingKey)) await mark("in-flight");
      if (refresh && !await get(refreshKey)) await put(refreshKey, refresh).catch(() => undefined);
      return true;
    }).catch(() => false);
    if (persisted) {
      await boundedCleanup(signal => storage.run(() => recoverQuarantine(signal, false, refresh)));
      return;
    }
    if (refresh) await boundedCleanup(signal => revokePersistentIdentitySession(identityOrigin, refresh, signal));
    await boundedCleanup(signal => revokeVerifiedIdentitySession(identityOrigin, bearer, signal));
  }

  async function verifyCaptainCode(ticket: string, code: string, signal: AbortSignal): Promise<CaptainVerifiedResult> {
    requireOwners();
    if (admissionBusy) throw signOutRequired();
    admissionBusy = true;
    try {
      await identityReads.idle();
      await storage.run(async () => {
        if (await hasLocalCredentials()) throw signOutRequired();
        checkActive(signal);
      });
      const customerIssued = await verifyCustomerPhoneChallenge(identityOrigin, ticket, code, signal);
      let captainBearer: string | null = null;
      let refresh: string | null = null;
      try {
        const customer = await readVerifiedIdentitySession(identityOrigin, customerIssued.accessToken, signal);
        if (customer.role !== "customer") throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        if (await currentApplication(customerIssued.accessToken, customer.actorId, signal) === "PENDING") return { state: "pending" };
        checkActive(signal);
        const issued = await issueCaptain(customerIssued.accessToken, signal);
        captainBearer = issued.accessToken;
        const captain = await readVerifiedIdentitySession(identityOrigin, captainBearer, signal);
        if (captain.role !== "captain" || captain.actorId !== customer.actorId) {
          throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        }
        await readApprovedCaptainStanding(dshOrigin, captainBearer, "captain", captain.actorId, signal);
        checkActive(signal);
        refresh = (await establishPersistentIdentitySession(identityOrigin, captainBearer, signal)).refreshToken;
        await commitAdmission(captainBearer, refresh, signal);
        captainBearer = null;
        return { state: "approved", session: captain };
      } catch (error) {
        if (captainBearer) await abandonCaptain(captainBearer, refresh);
        if (signal.aborted ||
          (error instanceof IdentityClientError && error.code === "OPERATION_RESULT_UNKNOWN") ||
          (error instanceof CaptainStandingError &&
            ["CAPTAIN_NOT_ELIGIBLE", "OPERATION_RESULT_UNKNOWN"].includes(error.code))) throw error;
        throw new IdentityClientError(0, "PHONE_CHALLENGE_CONSUMED");
      } finally {
        await boundedCleanup(cleanup => revokeVerifiedIdentitySession(identityOrigin, customerIssued.accessToken, cleanup));
      }
    } finally {
      admissionBusy = false;
    }
  }

  // A protected view owns only its verified actor context. Recovery from the
  // entry view is explicitly unbound and owns the installed credential state.
  // A marker or a revoked access token alone cannot identify an actor.
  async function leaveCaptainAdmission(signal: AbortSignal, expectedActorId?: string): Promise<void> {
    // Retiring an installed Identity session must not depend on DSH availability.
    if (!configured()) throw unavailable();
    if (admissionBusy) throw signOutRequired();
    await storage.run(async () => {
      if (admissionBusy) throw signOutRequired();
      checkActive(signal);
      const marker = await get(pendingKey);
      const bearer = await get(accessKey);
      const refresh = await get(refreshKey);
      if (!marker && !bearer && !refresh) return;
      const contextChanged = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
      if (expectedActorId !== undefined) {
        if (!bearer) throw contextChanged();
        const current = await readVerifiedIdentitySession(identityOrigin, bearer, signal)
          .catch(error => { if (revoked(error)) throw contextChanged(); throw error; });
        if (current.role !== "captain" || current.actorId !== expectedActorId) throw contextChanged();
      }
      // The storage queue excludes other admission writes. Read back the
      // verified snapshot before granting authority to destructive recovery.
      if (await get(pendingKey) !== marker || await get(accessKey) !== bearer ||
          await get(refreshKey) !== refresh) throw contextChanged();
      checkActive(signal);
      if (!marker) await mark("sign-out");
      await recoverQuarantine(signal, true);
    });
  }
  // Only the installed admission owner may exchange a Captain bearer for an
  // owner receipt. Bind the operation to the rendered actor and DSH revision;
  // sign-out and role changes remain independent of in-flight owner requests.
  async function withVerifiedCaptainOwner<T extends { actorId: string }>(
    signal: AbortSignal, expected: CaptainStanding, mutation: boolean,
    action: (origin: string, bearer: string, actorId: string, signal: AbortSignal) => Promise<T>,
  ): Promise<Readonly<{ value: T; expiresAt: number }>> {
    requireOwners();
    checkActive(signal);
    const current = await currentCredential(signal);
    const actor = expected.actorId;
    if (!current || !actor || current.session.actorId !== actor ||
        expected.status !== "APPROVED" || !Number.isSafeInteger(expected.version) || expected.version < 1) throw stale();
    const bearer = current.bearer;
    const version = expected.version;
    const firstExpiry = identitySessionExpiryMilliseconds(current.session.sessionExpiresAt);
    if (firstExpiry === null) throw stale();
    const matches = (standing: CaptainStanding) => standing.actorId === actor &&
      standing.status === "APPROVED" && standing.version === version;
    function requireLifetime(expiry: number) {
      if (signal.aborted || admissionBusy || expiry <= Date.now()) throw stale();
    }
    async function requireCurrent(expiry: number) {
      requireLifetime(expiry);
      await storage.run(async () => {
        const marker = await get(pendingKey);
        const installedBearer = await get(accessKey);
        if (marker || installedBearer !== bearer) throw stale();
        requireLifetime(expiry);
      });
    }

    if (!matches(await readApprovedCaptainStanding(dshOrigin, bearer, "captain", actor, signal))) throw stale();
    await requireCurrent(firstExpiry);
    requireLifetime(firstExpiry);
    try {
      const value = await action(dshOrigin, bearer, actor, signal);
      if (value.actorId !== actor) throw stale();
      if (!matches(await readApprovedCaptainStanding(dshOrigin, bearer, "captain", actor, signal))) throw stale();
      const latest = await readVerifiedIdentitySession(identityOrigin, bearer, signal);
      const latestExpiry = identitySessionExpiryMilliseconds(latest.sessionExpiresAt);
      if (latest.role !== "captain" || latest.actorId !== actor || latestExpiry === null) throw stale();
      const expiresAt = Math.min(firstExpiry, latestExpiry);
      await requireCurrent(expiresAt);
      requireLifetime(expiresAt);
      return { value, expiresAt };
    } catch (error) {
      // Once dispatched, an interruption or lost/rejected receipt does not
      // authorize a new operation. Notification acknowledgements recover by
      // rereading the same recipient/event, never by inventing confirmation.
      if (mutation) throw unknown();
      throw error;
    }
  }
  return { readCaptainAdmission, requestCaptainPhoneCode, verifyCaptainCode, leaveCaptainAdmission, withVerifiedCaptainOwner };
}

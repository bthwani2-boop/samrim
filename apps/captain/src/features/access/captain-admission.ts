import type * as DshSdk from "@bthwani/dsh";
import { type CaptainStanding, CaptainStandingError } from "@bthwani/dsh";
import type * as IdentitySdk from "@bthwani/identity";
import { confirmIdentityRevocation, IdentityClientError, identitySessionExpiryMilliseconds, isIdentitySessionDenied, isIdentityActorId, parseNativeIdentityBinding, type VerifiedIdentitySession } from "@bthwani/identity";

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
const bindingKey = accessKey + ".binding.v1";

type Marker = "in-flight" | "refreshing" | "sign-out" | "owner-denied";
type InstalledCredentials = Readonly<{ marker: string | null; bearer: string | null; refresh: string | null; binding: string | null }>;
type Retirement = Readonly<{ kind: "bound"; actorId: string } | { kind: "installed"; receivedRefresh?: string | null }>;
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
  const mark = async (state: Marker) => {
    await put(pendingKey, state).catch(() => undefined);
    if (await get(pendingKey) !== state) throw unknown();
  };
  const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
  const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
  const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
  const signOutRequired = () => new IdentityClientError(409, "SIGN_OUT_REQUIRED");
  const contextChanged = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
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

  // The storage queue owns the exact installed snapshot. An incomplete
  // family blocks new admission until explicitly retired.
  async function installed(): Promise<InstalledCredentials> {
    return { marker: await get(pendingKey), bearer: await get(accessKey), refresh: await get(refreshKey), binding: await get(bindingKey) };
  }
  function sameInstalled(left: InstalledCredentials, right: InstalledCredentials): boolean {
    return left.marker === right.marker && left.bearer === right.bearer && left.refresh === right.refresh && left.binding === right.binding;
  }
  function actorOf(saved: InstalledCredentials): string | null {
    if (saved.binding === null) return null;
    const actor = parseNativeIdentityBinding(saved.binding, identityOrigin);
    if (!actor) throw contextChanged();
    return actor.actorId;
  }
  function bindingFor(actorId: string): string {
    if (!isIdentityActorId(actorId)) throw contextChanged();
    return JSON.stringify({ origin: identityOrigin, actorId });
  }
  async function hasLocalCredentials(): Promise<boolean> {
    const saved = await installed();
    return Boolean(saved.marker || saved.bearer || saved.refresh || saved.binding);
  }
  async function entryGuest(standingReady: boolean): Promise<CaptainAdmissionState> {
    return storage.run(async () => guest(true, standingReady, await hasLocalCredentials()));
  }
  async function removeConfirmed(key: string): Promise<void> {
    await remove(key).catch(() => undefined);
    if (await get(key) !== null) throw unknown();
  }

  // One retirement foundation owns all installed credential removal.
  // A bound request has no authority over an unverified refresh family;
  // explicit installed recovery and issued-receipt cleanup are distinct.
  async function retireInstalled(saved: InstalledCredentials, scope: Retirement, signal: AbortSignal): Promise<void> {
    if (!saved.marker || !sameInstalled(saved, await installed())) throw unknown();
    checkActive(signal);
    const actor = actorOf(saved);
    if (scope.kind === "bound" && actor && actor !== scope.actorId) throw contextChanged();
    if (scope.kind === "installed" && actor && saved.bearer) {
      const current = await readVerifiedIdentitySession(identityOrigin, saved.bearer, signal)
        .catch(error => { if (isIdentitySessionDenied(error)) return null; throw error; });
      if (current && (current.actorId !== actor || current.role !== "captain")) throw contextChanged();
    }
    if (!sameInstalled(saved, await installed())) throw unknown();
    checkActive(signal);
    const received = scope.kind === "installed" ? scope.receivedRefresh : null;
    if (received && saved.refresh && received !== saved.refresh) throw stale();
    const refresh = saved.refresh ?? received;
    if (refresh) {
      if (scope.kind === "bound") {
        try {
          await revokePersistentIdentitySession(identityOrigin, refresh, signal, { actorId: scope.actorId, role: "captain" });
        } catch (error) {
          // A missing/revoked refresh does not prove its actor. A mismatch
          // or unverified family cannot admit further deletion or fallback.
          if (isIdentitySessionDenied(error) || (error instanceof IdentityClientError &&
              error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED")) throw contextChanged();
          throw error;
        }
      } else {
        await confirmIdentityRevocation(() => revokePersistentIdentitySession(identityOrigin, refresh, signal,
          actor ? { actorId: actor, role: "captain" } : undefined));
      }
    }
    if (!sameInstalled(saved, await installed())) throw unknown();
    checkActive(signal);
    const bearer = saved.bearer;
    if (bearer && (scope.kind === "bound" || saved.marker !== "owner-denied")) {
      await confirmIdentityRevocation(() => revokeVerifiedIdentitySession(identityOrigin, bearer, signal));
    }
    if (!sameInstalled(saved, await installed())) throw unknown();
    checkActive(signal);
    if (saved.refresh) await removeConfirmed(refreshKey);
    if (saved.bearer) await removeConfirmed(accessKey);
    if (saved.binding !== null) await removeConfirmed(bindingKey);
    await removeConfirmed(pendingKey);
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
        const snapshot = await installed();
        return admissionBusy || snapshot.marker || !snapshot.bearer ? null : { ...snapshot, bearer: snapshot.bearer };
      });
      if (!saved) return null;
      let expected: InstalledCredentials = saved;
      const actor = actorOf(saved);
      try {
        const result = await readPersistentIdentityRole(
          identityOrigin, saved.bearer, saved.refresh, "captain", signal,
          () => storage.run(async () => {
            if (signal.aborted || expected.marker || !sameInstalled(expected, await installed())) throw stale();
            await mark("refreshing");
            expected = { ...expected, marker: "refreshing" };
            if (!sameInstalled(expected, await installed())) throw unknown();
          }),
          (issued, previous, rotated) => storage.run(async () => {
            if (!sameInstalled(expected, await installed()) || expected.bearer !== previous ||
                (rotated ? expected.marker !== "refreshing" : Boolean(expected.marker) || signal.aborted)) return false;
            await put(refreshKey, issued.refreshToken);
            if (rotated) {
              await put(accessKey, issued.accessToken);
              await releaseCredentialHandoff(issued.accessToken, issued.refreshToken, "refreshing", expected.binding);
            }
            expected = { ...expected, refresh: issued.refreshToken, bearer: rotated ? issued.accessToken : expected.bearer, marker: null };
            if (!sameInstalled(expected, await installed())) throw unknown();
            return true;
          }),
          actor ?? undefined,
        );
        if (result.session.role !== "captain" || (actor && result.session.actorId !== actor)) throw contextChanged();
        return storage.run(async () => {
          if (signal.aborted || admissionBusy || expected.marker || expected.bearer !== result.bearer ||
              !sameInstalled(expected, await installed())) throw stale();
          // Adopt legacy storage only after a verified Identity receipt. An
          // expired unbound credential never supplies an actor expectation.
          if (expected.binding === null) {
            const binding = bindingFor(result.session.actorId);
            await put(bindingKey, binding);
            expected = { ...expected, binding };
            if (!sameInstalled(expected, await installed())) throw unknown();
          }
          if (signal.aborted) throw stale();
          return result;
        });
      } catch (error) {
        if (!isIdentitySessionDenied(error) || signal.aborted) throw error;
        await storage.run(async () => {
          if (!sameInstalled(expected, await installed())) return;
          if (!expected.marker) await mark("owner-denied");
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
      const saved = await installed();
      const stillCurrent = !signal.aborted && !admissionBusy &&
        !saved.marker && saved.bearer === bearer && actorOf(saved) === session.actorId && expiry > Date.now();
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
  async function releaseCredentialHandoff(bearer: string, refresh: string, marker: Marker, binding: string | null): Promise<void> {
    if (await get(pendingKey) !== marker || await get(accessKey) !== bearer ||
        await get(refreshKey) !== refresh || await get(bindingKey) !== binding) throw unknown();
    await removeConfirmed(pendingKey);
  }

  async function commitAdmission(bearer: string, refresh: string, actorId: string, signal: AbortSignal): Promise<void> {
    await storage.run(async () => {
      checkActive(signal);
      if (await hasLocalCredentials()) throw signOutRequired();
      const binding = bindingFor(actorId);
      try {
        await mark("in-flight");
        await put(accessKey, bearer);
        checkActive(signal);
        await put(refreshKey, refresh);
        await put(bindingKey, binding);
        checkActive(signal);
        await releaseCredentialHandoff(bearer, refresh, "in-flight", binding);
      } catch {
        // Identity already issued a session; storage failure is not a
        // definitive rejection of that owner operation.
        throw unknown();
      }
    });
  }

  async function abandonCaptain(bearer: string, refresh: string | null): Promise<void> {
    const saved = await storage.run(async () => {
      if (await get(accessKey) !== bearer) return null;
      // Quarantine the exact issued bearer; a delayed cleanup never adopts
      // an installed snapshot belonging to a different admission.
      if (!await get(pendingKey)) await mark("in-flight");
      if (refresh && !await get(refreshKey)) await put(refreshKey, refresh).catch(() => undefined);
      const current = await installed();
      if (current.bearer !== bearer || !current.marker) return null;
      return current;
    }).catch(() => null);
    if (saved) {
      await boundedCleanup(signal => storage.run(() => retireInstalled(saved, { kind: "installed", receivedRefresh: refresh }, signal)));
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
        await commitAdmission(captainBearer, refresh, captain.actorId, signal);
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

  // The protected view may retire only a verified actor context. Entry
  // recovery is explicitly unbound and owns the installed credential state.
  async function leaveCaptainAdmission(signal: AbortSignal, expectedActorId?: string): Promise<void> {
    if (!configured()) throw unavailable();
    if (admissionBusy) throw signOutRequired();
    await storage.run(async () => {
      if (admissionBusy) throw signOutRequired();
      checkActive(signal);
      const before = await installed();
      if (!before.marker && !before.bearer && !before.refresh && !before.binding) return;
      const scope: Retirement = expectedActorId === undefined ? { kind: "installed" } : { kind: "bound", actorId: expectedActorId };
      if (scope.kind === "bound") {
        if (!before.bearer || (before.binding !== null && actorOf(before) !== scope.actorId)) throw contextChanged();
        const current = await readVerifiedIdentitySession(identityOrigin, before.bearer, signal)
          .catch(error => { if (isIdentitySessionDenied(error)) throw contextChanged(); throw error; });
        if (current.role !== "captain" || current.actorId !== scope.actorId) throw contextChanged();
      }
      if (!sameInstalled(before, await installed())) throw contextChanged();
      checkActive(signal);
      const saved = before.marker ? before : { ...before, marker: "sign-out" };
      if (!before.marker) await mark("sign-out");
      try {
        await retireInstalled(saved, scope, signal);
      } catch (error) {
        // The owner definitively refused the bound family before mutation.
        // Roll back only this call's newly created marker, never peer state
        // or an existing recovery marker. Unknown effects stay quarantined.
        if (!before.marker && error instanceof IdentityClientError && error.code === "CAPTAIN_CONTEXT_CHANGED") {
          if (!sameInstalled(saved, await installed())) throw unknown();
          await removeConfirmed(pendingKey);
        }
        throw error;
      }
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
        const saved = await installed();
        if (saved.marker || saved.bearer !== bearer || actorOf(saved) !== actor) throw stale();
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

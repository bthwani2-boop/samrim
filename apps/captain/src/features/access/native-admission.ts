import type * as DshSdk from "@bthwani/dsh";
import { type CaptainStanding, CaptainStandingError, captainStandingFrom, type DshPublicError, settleDshOwnerRefusal } from "@bthwani/dsh";
import type * as IdentitySdk from "@bthwani/identity";
import { constrainIdentitySessionLifetime, createIdentityExpiryClock, createNativeCredentialStorage, createNativeIdentityQueue, createNativeIdentitySettlement, formatNativeIdentityBinding, IdentityClientError, identitySessionClock, isIdentityActorId, isIdentitySessionDenied, type NativeCredentialSnapshot, nativeSessionPresentation, parseNativeIdentityBinding, parseVerifiedIdentitySession, requireLivePersistentGrant, sameNativeCredentialSnapshot } from "@bthwani/identity";
import { type CaptainAdmissionState, type CaptainFamily, type CaptainVerifiedResult, captainAdmission, captainEligibilityDenied, captainStandingDenied } from "./admission-contract.ts";
import { type CaptainSessionView, captureCaptainSession } from "./captain-session.ts";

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
  onBeforeSignOut?: (actorId: string, bearer: string, signal: AbortSignal) => Promise<void>;
}>;

type InstalledCredentials = NativeCredentialSnapshot;
type Retirement = Readonly<{ kind: "bound"; actorId: string } | { kind: "installed"; receivedRefresh?: string | null }>;
type Current = Awaited<ReturnType<typeof IdentitySdk.readPersistentIdentityRole>> & Readonly<{ snapshot: InstalledCredentials }>;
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
  const credentials = createNativeCredentialStorage(secureStorage, "captain");
  const installed = credentials.read;
  const sameInstalled = sameNativeCredentialSnapshot;
  const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
  const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
  const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
  const signOutRequired = () => new IdentityClientError(409, "SIGN_OUT_REQUIRED");
  const contextChanged = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");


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
  const storage = createNativeIdentityQueue();
  const identityReads = createNativeIdentityQueue();
  const expiryNow = createIdentityExpiryClock();
  let admissionBusy = false;

  // The storage queue owns the exact installed snapshot. An incomplete
  // family blocks new admission until explicitly retired.
  function actorOf(saved: InstalledCredentials): string | null {
    if (saved.binding === null) return null;
    const actor = parseNativeIdentityBinding(saved.binding, identityOrigin);
    if (!actor) throw contextChanged();
    return actor.actorId;
  }
  function bindingFor(actorId: string, familyId: string): string {
    const encoded = formatNativeIdentityBinding(identityOrigin, actorId, familyId);
    if (!encoded) throw contextChanged();
    return encoded;
  }
  async function hasLocalCredentials(): Promise<boolean> {
    const saved = await installed();
    return Boolean(saved.marker || saved.bearer || saved.refresh || saved.binding);
  }
  async function entryGuest(standingReady: boolean): Promise<CaptainAdmissionState> {
    return storage.run(async () => {
      if (await hasLocalCredentials()) throw unknown();
      return captainAdmission(true, standingReady, null);
    });
  }

  // Entry chooses the admitted retirement scope; Identity owns the
  // actual owner revocation and durable deletion sequence.
  function retireInstalled(saved: InstalledCredentials, scope: Retirement, signal: AbortSignal): Promise<void> {
    return credentials.retire(identityOrigin, saved, actorOf(saved), scope, signal, identity);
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

  async function currentCredential(signal: AbortSignal, entry = false): Promise<Current | null> {
    return identityReads.run(async () => {
      if (signal.aborted || admissionBusy) return null;
      const saved = await storage.run(async () => {
        const snapshot = await installed();
        if (admissionBusy) return null;
        if (snapshot.marker || !snapshot.bearer) {
          if (entry && !await credentials.recover(identityOrigin, snapshot, actorOf(snapshot), signal, identity)) throw unknown();
          return null;
        }
        return { ...snapshot, bearer: snapshot.bearer };
      });
      if (!saved) return null;
      const result = await credentials.renew(identityOrigin, saved, actorOf(saved), signal,
        expiryNow, storage.run, () => admissionBusy, readPersistentIdentityRole);
      if (result.kind === "ready") return result;
      if (entry) await storage.run(async () => {
        if (admissionBusy) throw stale();
        if (!await credentials.recover(identityOrigin, result.snapshot, actorOf(result.snapshot), signal, identity)) throw unknown();
      });
      return null;
    });
  }

  // Keep the original credential pair, not merely the actor or access token.
  // Identity owns expiry and owner settlement; Captain supplies its exact
  // installed context and retains the independent DSH standing requirement.
  function settlementFor(current: Current, signal: AbortSignal) {
    return createNativeIdentitySettlement(current.session, signal, expiryNow,
      () => storage.run(async () => {
        if (admissionBusy || !sameInstalled(current.snapshot, await installed()) || admissionBusy) throw stale();
      }),
      () => readVerifiedIdentitySession(identityOrigin, current.bearer, signal));
  }

  async function readCaptainAdmission(signal: AbortSignal, expected?: CaptainFamily): Promise<CaptainAdmissionState> {
    if (expected !== undefined) throw contextChanged();
    if (!configured()) return captainAdmission(false, false, null);
    const standingReady = Boolean(dshOrigin);
    const current = await currentCredential(signal, true);
    if (!current || signal.aborted) return entryGuest(standingReady);
    const settlement = settlementFor(current, signal);
    await settlement.requireCurrent();
    let outcome: { kind: "approved"; standing: CaptainStanding } | { kind: "not-admitted" };
    if (standingReady) {
      try {
        outcome = { kind: "approved", standing: await readApprovedCaptainStanding(dshOrigin, current.bearer, "captain", current.session.actorId, signal) };
      } catch (error) {
        if (!captainStandingDenied(error)) throw error;
        outcome = { kind: "not-admitted" };
      }
    } else {
      outcome = { kind: "not-admitted" };
    }
    // Missing DSH configuration and definitive refusal withdraw workspace
    // access without erasing a verifiable Identity context. Only incomplete
    // installed credentials enter the unidentified recovery path above.
    const verified = await settlement.confirm();
    return captainAdmission(true, standingReady, nativeSessionPresentation(verified.session), undefined, outcome.kind === "approved" ? outcome.standing : undefined);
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
      if (!captainEligibilityDenied(error)) throw error;
    }
    try {
      return await requestCaptainApplication(dshOrigin, bearer, actorId, signal);
    } catch (error) {
      if (!(error instanceof CaptainStandingError && error.code === "OPERATION_RESULT_UNKNOWN") || signal.aborted) throw error;
      try {
        return await readCaptainApplication(dshOrigin, bearer, actorId, signal);
      } catch (readError) {
        if (captainEligibilityDenied(readError)) throw readError;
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

  async function commitAdmission(bearer: string, grant: IdentitySdk.PersistentIdentityGrant, receipt: IdentitySdk.VerifiedIdentitySession,
    signal: AbortSignal, acknowledge: () => void) {
    return storage.run(async () => {
      checkActive(signal);
      let expected = await installed();
      if (expected.marker || expected.bearer || expected.refresh || expected.binding) throw signOutRequired();
      const familyReceipt = Object.freeze({ ...receipt, familyId: grant.familyId });
      identitySessionClock(familyReceipt, identitySessionClock(receipt));
      const binding = bindingFor(receipt.actorId, grant.familyId);
      const requireInstalled = async () => {
        if (!sameInstalled(expected, await installed())) throw unknown();
      };
      const verify = () => readVerifiedIdentitySession(identityOrigin, bearer, signal);
      const settlement = createNativeIdentitySettlement(familyReceipt, signal, expiryNow, requireInstalled, verify);
      await settlement.requireCurrent();
      try {
        expected = await credentials.change(expected, "marker", "in-flight");
        expected = await credentials.change(expected, "bearer", bearer);
        checkActive(signal);
        expected = await credentials.change(expected, "refresh", grant.refreshToken);
        expected = await credentials.change(expected, "binding", binding);
      } catch {
        // A received session and refresh are not disproved by local failure.
        throw unknown();
      }
      // Keep the issued generation quarantined until both original owners
      // confirm the same actor and the initiating lifetime still permits use.
      await settlement.requireCurrent();
      await readApprovedCaptainStanding(dshOrigin, bearer, "captain", receipt.actorId, signal);
      const confirmed = await settlement.confirm();
      requireLivePersistentGrant(grant);
      try {
        expected = await credentials.release(expected);
      } catch {
        throw unknown();
      }
      acknowledge();
      requireLivePersistentGrant(grant);
      // The release acknowledgement is also asynchronous. A shorter
      // confirmed lifetime and the exact installed generation must survive it.
      const delivery = createNativeIdentitySettlement(confirmed.session, signal, expiryNow, requireInstalled, verify);
      await delivery.requireCurrent();
      return Object.freeze({
        grant,
        confirm: async () => {
          await delivery.requireCurrent();
          requireLivePersistentGrant(grant);
          await readApprovedCaptainStanding(dshOrigin, bearer, "captain", confirmed.session.actorId, signal);
          return delivery.confirm();
        },
      });
    });
  }

  async function abandonCaptain(bearer: string, refresh: string | null, actorId: string | null, familyId: string | null): Promise<void> {
    const saved = await storage.run(async () => {
      let current = await installed();
      if (current.bearer !== bearer || (current.refresh !== null && current.refresh !== refresh) ||
          (current.binding !== null && (!actorId || !familyId || current.binding !== bindingFor(actorId, familyId))) ||
          (current.marker !== null && current.marker !== "in-flight")) return null;
      // Only the issued handoff may be quarantined; never adopt successor state.
      if (!current.marker) current = await credentials.change(current, "marker", "in-flight");
      if (refresh && !current.refresh) current = await credentials.change(current, "refresh", refresh);
      return current;
    }).catch(() => null);
    if (saved) {
      await boundedCleanup(signal => storage.run(() => retireInstalled(saved, { kind: "installed", receivedRefresh: refresh }, signal)));
      return;
    }
    if (refresh && actorId && familyId) await boundedCleanup(signal => revokePersistentIdentitySession(identityOrigin, refresh,
      { actorId, role: "captain", familyId }, signal));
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
      let actorId: string | null = null;
      let familyId: string | null = null;
      let acknowledged = false;
      type Outcome = { kind: "pending"; customer: IdentitySdk.VerifiedIdentitySession } |
        { kind: "approved"; receipt: Awaited<ReturnType<typeof commitAdmission>> } |
        { kind: "failure"; error: unknown };
      let outcome: Outcome;
      try {
        const customer = constrainIdentitySessionLifetime(await readVerifiedIdentitySession(identityOrigin, customerIssued.accessToken, signal), customerIssued);
        if (customer.role !== "customer") throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        if (await currentApplication(customerIssued.accessToken, customer.actorId, signal) === "PENDING") {
          outcome = { kind: "pending", customer };
        } else {
          checkActive(signal);
          const issued = await issueCaptain(customerIssued.accessToken, signal);
          captainBearer = issued.accessToken;
          const captain = constrainIdentitySessionLifetime(await readVerifiedIdentitySession(identityOrigin, captainBearer, signal), issued);
          if (captain.role !== "captain" || captain.actorId !== customer.actorId) {
            throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
          }
          actorId = captain.actorId;
          await readApprovedCaptainStanding(dshOrigin, captainBearer, "captain", captain.actorId, signal);
          checkActive(signal);
          const grant = await establishPersistentIdentitySession(identityOrigin, captainBearer, signal);
          refresh = grant.refreshToken;
          familyId = grant.familyId;
          requireLivePersistentGrant(grant);
          const receipt = await commitAdmission(captainBearer, grant, captain, signal,
            () => { acknowledged = true; captainBearer = null; });
          outcome = { kind: "approved", receipt };
        }
      } catch (error) {
        if (captainBearer) await abandonCaptain(captainBearer, refresh, actorId, familyId);
        const known = signal.aborted ||
          (error instanceof IdentityClientError && error.code === "OPERATION_RESULT_UNKNOWN") ||
          captainEligibilityDenied(error) ||
          (error instanceof CaptainStandingError && error.code === "OPERATION_RESULT_UNKNOWN");
        outcome = { kind: "failure", error: acknowledged ? unknown() : known ? error : new IdentityClientError(0, "PHONE_CHALLENGE_CONSUMED") };
      } finally {
        await boundedCleanup(cleanup => revokeVerifiedIdentitySession(identityOrigin, customerIssued.accessToken, cleanup));
      }
      // Retire the temporary Customer credential before admitting any result.
      // Acknowledged Captain credentials belong to recovery, not compensation:
      // a lost presentation receipt must never revoke or replay that family.
      checkActive(signal);
      if (outcome.kind === "failure") throw outcome.error;
      try {
        if (outcome.kind === "pending") {
          parseVerifiedIdentitySession(outcome.customer, expiryNow);
          checkActive(signal);
          return { state: "pending" };
        }
        const { receipt } = outcome;
        const confirmed = await storage.run(receipt.confirm);
        requireLivePersistentGrant(receipt.grant);
        const session = parseVerifiedIdentitySession(confirmed.session, expiryNow);
        checkActive(signal);
        return { state: "approved", session: nativeSessionPresentation(session) };
      } catch {
        throw unknown();
      }
    } finally {
      admissionBusy = false;
    }
  }

  // Logout is an explicit operation on a verified actor. Unidentified
  // device state is reconciled by the Identity storage lifecycle on entry.
  async function leaveCaptainAdmission(signal: AbortSignal, expectedActorId: string, familyId?: string): Promise<void> {
    if (familyId !== undefined) throw contextChanged();
    if (!configured()) throw unavailable();
    if (!isIdentityActorId(expectedActorId)) throw contextChanged();
    if (admissionBusy) throw signOutRequired();
    await storage.run(async () => {
      if (admissionBusy) throw signOutRequired();
      checkActive(signal);
      const before = await installed();
      if (!before.marker && !before.bearer && !before.refresh && !before.binding) return;
      const scope = { kind: "bound", actorId: expectedActorId } as const;
      if (!before.bearer || (before.binding !== null && actorOf(before) !== scope.actorId)) throw contextChanged();
      const current = await readVerifiedIdentitySession(identityOrigin, before.bearer, signal)
        .catch(error => { if (isIdentitySessionDenied(error)) throw contextChanged(); throw error; });
      if (current.role !== "captain" || current.actorId !== scope.actorId) throw contextChanged();
      if (!sameInstalled(before, await installed())) throw contextChanged();
      checkActive(signal);
      if (binding.onBeforeSignOut) {
        await boundedCleanup(cleanupSignal => binding.onBeforeSignOut!(scope.actorId, before.bearer!, cleanupSignal));
      }
      const saved = before.marker ? before : await credentials.change(before, "marker", "sign-out");
      try {
        await retireInstalled(saved, scope, signal);
      } catch (error) {
        // The owner definitively refused the bound family before mutation.
        // Roll back only this call's newly created marker, never peer state
        // or an existing recovery marker. Unknown effects stay quarantined.
        if (!before.marker && error instanceof IdentityClientError && error.code === "CAPTAIN_CONTEXT_CHANGED") {
          if (!sameInstalled(saved, await installed())) throw unknown();
          await credentials.change(saved, "marker", null);
        }
        throw error;
      }
    });
  }
  // Bind each private operation to the initiating Identity receipt and DSH
  // standing. Success and authentic owner refusal share the same confirmation.
  // A local exception or lost confirmation never settles a dispatched write.
  async function withVerifiedCaptainOwner<T extends { actorId: string }>(
    signal: AbortSignal, expected: CaptainStanding, initiating: CaptainSessionView | null, familyId: string | undefined,
    mutation: boolean, action: (origin: string, bearer: string, actorId: string, signal: AbortSignal) => Promise<T>,
  ): Promise<Readonly<{ value: T; expiresAt: number }>> {
    requireOwners();
    checkActive(signal);
    if (familyId !== undefined) throw contextChanged();
    const evidence = captureCaptainSession(initiating, expiryNow);
    if (!evidence) throw contextChanged();
    const { session, expiresAt: initialExpiry, now } = evidence;
    let standing: CaptainStanding;
    try { standing = captainStandingFrom(expected, session.actorId); }
    catch { throw contextChanged(); }
    const actor = session.actorId, version = standing.version;
    function requireInitiating(): number {
      if (initialExpiry <= Math.max(now(), expiryNow())) throw contextChanged();
      return initialExpiry;
    }
    requireInitiating();
    const current = await currentCredential(signal);
    requireInitiating();
    if (!current || current.session.actorId !== actor || current.session.role !== "captain") throw stale();
    const bearer = current.bearer;
    const settlement = settlementFor(current, signal);
    const matches = (observed: CaptainStanding) => observed.actorId === actor &&
      observed.status === "APPROVED" && observed.version === version;
    await settlement.requireCurrent();
    requireInitiating();
    if (!matches(await readApprovedCaptainStanding(dshOrigin, bearer, "captain", actor, signal))) throw stale();
    await settlement.requireCurrent();
    requireInitiating();

    let outcome: { ok: true; value: T } | { ok: false; refusal: DshPublicError };
    try {
      outcome = { ok: true, value: await action(dshOrigin, bearer, actor, signal) };
    } catch (cause) {
      if (!mutation) throw cause;
      const refusal = settleDshOwnerRefusal(cause, initialExpiry);
      if (!refusal) throw unknown();
      outcome = { ok: false, refusal };
    }

    let expiresAt: number;
    try {
      requireInitiating();
      if (outcome.ok && outcome.value.actorId !== actor) throw stale();
      if (!matches(await readApprovedCaptainStanding(dshOrigin, bearer, "captain", actor, signal))) throw stale();
      const confirmed = await settlement.confirm();
      expiresAt = Math.min(requireInitiating(), confirmed.expiresAt);
      checkActive(signal);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.max(now(), expiryNow())) throw stale();
    } catch (cause) {
      if (mutation) throw unknown();
      throw cause;
    }
    if (!outcome.ok) {
      const refusal = settleDshOwnerRefusal(outcome.refusal, expiresAt);
      if (!refusal || refusal.settledExpiresAt === undefined || refusal.settledExpiresAt <= Math.max(now(), expiryNow())) throw unknown();
      throw refusal;
    }
    return { value: outcome.value, expiresAt };
  }
  return { readCaptainAdmission, requestCaptainPhoneCode, verifyCaptainCode, leaveCaptainAdmission, withVerifiedCaptainOwner };
}

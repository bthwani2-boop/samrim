import { browserDshOriginAdmitted, readBrowserCaptainStanding } from "@bthwani/dsh";
import {
  type BrowserIdentitySession, createBrowserIdentitySession, createIdentityExpiryClock, IdentityClientError,
  identitySessionClock, identitySessionExpiryMilliseconds, isIdentitySessionContextChanged, parseVerifiedIdentitySession, type VerifiedIdentitySession,
} from "@bthwani/identity";
import { type CaptainAdmissionPort, type CaptainAdmissionState, type CaptainFamily, captainAdmission, captainStandingDenied } from "./admission-contract.ts";

const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
const changed = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");

function projection(session: BrowserIdentitySession, expiresAt?: number): VerifiedIdentitySession {
  return parseVerifiedIdentitySession({ actorId: session.actorId, role: session.role,
    sessionExpiresAt: expiresAt === undefined || expiresAt === identitySessionExpiryMilliseconds(session.sessionExpiresAt)
      ? session.sessionExpiresAt : new Date(expiresAt).toISOString() }, identitySessionClock(session));
}

export function createCaptainBrowserAdmission(identityOrigin: string, dshOrigin: string): CaptainAdmissionPort {
  const identity = createBrowserIdentitySession(identityOrigin, "captain");
  const standingReady = browserDshOriginAdmitted(dshOrigin);
  function requireOwners() {
    if (!identity.configured() || !standingReady) throw unavailable();
  }
  async function read(signal: AbortSignal, expected?: CaptainFamily): Promise<CaptainAdmissionState> {
    const now = createIdentityExpiryClock();
    signal.throwIfAborted();
    if (!identity.configured()) return captainAdmission(false, false, null);
    const state = await identity.renew(signal, expected);
    signal.throwIfAborted();
    if (!state.enabled) return captainAdmission(false, false, null);
    const session = state.session;
    if (!session) {
      if (expected) throw changed();
      if (state.renewalRequired) throw new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
      return captainAdmission(true, standingReady, null);
    }
    if (expected && (session.actorId !== expected.actorId || session.familyId !== expected.familyId)) throw changed();
    const original = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    const logoutOnly = (standingReady: boolean): CaptainAdmissionState => {
      if (original === null || original <= now()) throw changed();
      return captainAdmission(true, standingReady, projection(session), session.familyId);
    };
    if (!standingReady) return logoutOnly(false);
    try {
      const { value: standing, expiresAt } = await readBrowserCaptainStanding(identityOrigin, dshOrigin, session, signal);
      signal.throwIfAborted();
      if (original === null || !Number.isFinite(expiresAt) || expiresAt <= now() || expiresAt > original) throw changed();
      return captainAdmission(true, true, projection(session, expiresAt), session.familyId, standing);
    } catch (error) {
      // DSH refusal cannot authorize a workspace. The SDK verifies the same
      // family after the refusal; keep only the context for explicit logout.
      if (captainStandingDenied(error)) return logoutOnly(true);
      throw error;
    }
  }
  return {
    read,
    async requestCode(phone, signal) {
      requireOwners();
      return identity.requestCode(phone, signal);
    },
    async verify(ticket, code, signal) {
      requireOwners();
      const session = await identity.verify(ticket, code, signal);
      return { state: "approved", session: projection(session), familyId: session.familyId };
    },
    async leave(signal, actorId, familyId) {
      if (!identity.configured()) throw unavailable();
      if (actorId === undefined || familyId === undefined) throw changed();
      const expected = { actorId, familyId };
      try {
        await identity.leave(signal, expected);
      } catch (error) {
        if (isIdentitySessionContextChanged(error)) throw changed();
        throw error;
      }
    },
  };
}

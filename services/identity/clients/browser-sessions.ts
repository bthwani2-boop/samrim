import { encodeFamilyContext } from "./persistent-sessions.ts";
import { issueCustomerPhoneChallenge, normalizeYemeniMobile, validatePhoneProof } from "./phone-challenge.ts";
import {
  type BrowserCartOperation, type BrowserIdentityRole, browserRoleOrigin, browserSessionOwnerRequest, exactKeys,
  IdentityClientError, isIdentityActorId, sessionExpiryMilliseconds, sessionFrom,
} from "./transport.ts";
import type { VerifiedIdentitySession } from "./types.ts";

export type BrowserIdentitySession = Readonly<VerifiedIdentitySession & { familyId: string }>;
type BrowserFamily = Pick<BrowserIdentitySession, "actorId" | "familyId">;

export type BrowserSessionState = Readonly<{
  enabled: boolean;
  session: BrowserIdentitySession | null;
  renewalRequired: boolean;
}>;

const familyID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
const changed = () => new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
const invalidMutation = () => new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");

function stateFrom(value: unknown, role: BrowserIdentityRole, mutation: boolean): BrowserSessionState {
  const invalid = () => new IdentityClientError(502, mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const state = value as Record<string, unknown>;
  if (!exactKeys(state, ["enabled", "session", "renewalRequired", "familyId"]) ||
      typeof state.enabled !== "boolean" || typeof state.renewalRequired !== "boolean" ||
      (!state.enabled && (state.session !== null || state.renewalRequired))) throw invalid();
  let session: BrowserIdentitySession | null = null;
  if (state.session !== null) {
    if (typeof state.familyId !== "string" || !familyID.test(state.familyId)) throw invalid();
    try { session = { ...sessionFrom(state.session), familyId: state.familyId }; }
    catch { throw invalid(); }
    if (session.role !== role) throw invalid();
  } else if (state.familyId !== null) throw invalid();
  return Object.freeze({ enabled: state.enabled, session: session && Object.freeze(session), renewalRequired: state.renewalRequired });
}

/** Identity owns browser cookies and durable families. No application storage.
 * A dispatched credential change retains its native cross-tab lock through
 * bounded settlement even if the initiating view departs.
 */
export function createBrowserIdentitySession(baseUrl: string, role: BrowserIdentityRole) {
  function configured() { return browserRoleOrigin(baseUrl, role) !== null; }
  function checkFamily(expected: BrowserFamily | undefined) {
    if (expected !== undefined && (!expected || !isIdentityActorId(expected.actorId) ||
        typeof expected.familyId !== "string" || !familyID.test(expected.familyId))) {
      throw new IdentityClientError(400, "INVALID_REQUEST");
    }
  }
  function constrain(state: BrowserSessionState, expected: BrowserFamily | undefined, mutation = false) {
    if (expected && state.session &&
        (state.session.actorId !== expected.actorId || state.session.familyId !== expected.familyId)) {
      throw mutation ? invalidMutation() : changed();
    }
    return state;
  }
  async function serial<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw stale();
    if (!configured() || typeof navigator === "undefined" || !navigator.locks) {
      throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    }
    return navigator.locks.request("bthwani." + role + ".session", { mode: "exclusive", signal }, async () => {
      if (signal.aborted) throw stale();
      return run();
    });
  }
  async function observe(signal: AbortSignal) {
    return stateFrom(await browserSessionOwnerRequest(baseUrl, role, "getBrowserSession", signal), role, false);
  }
  async function requireGuest(signal: AbortSignal) {
    const current = await observe(signal);
    if (!current.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
    if (current.session || current.renewalRequired) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
  }
  async function mutate<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw stale();
    try {
      const result = await run();
      if (signal.aborted) throw unknown();
      return result;
    } catch (error) {
      if (signal.aborted) throw unknown();
      throw error;
    }
  }
  function context(expected: BrowserFamily | undefined) {
    return expected === undefined ? undefined : encodeFamilyContext({ actorId: expected.actorId, role }) + ":" + expected.familyId;
  }

  return {
    configured,
    async authorizeCart(signal: AbortSignal, expected: BrowserFamily, operation?: BrowserCartOperation): Promise<{ grant: string; expiresAt: number }> {
      checkFamily(expected);
      return serial(signal, async () => {
        const state = constrain(await observe(signal), expected);
        if (role !== "customer" || !state.enabled || !state.session) throw changed();
        const result = await browserSessionOwnerRequest(baseUrl, role, "issueBrowserCustomerCartGrant", signal, undefined, context(expected), operation);
        if (!result || typeof result !== "object" || !exactKeys(result as Record<string, unknown>, ["grant", "expiresAt"])) {
          throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        }
        const receipt = result as Record<string, unknown>;
        const expiresAt = sessionExpiryMilliseconds(receipt.expiresAt);
        if (typeof receipt.grant !== "string" || !/^[A-Za-z0-9_-]{90}[AEIMQUYcgkosw048]$/.test(receipt.grant) ||
            expiresAt === null || expiresAt <= Date.now()) {
          throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
        }
        return { grant: receipt.grant, expiresAt };
      });
    },
    async observe(signal: AbortSignal, expected?: BrowserFamily): Promise<BrowserSessionState> {
      checkFamily(expected);
      return serial(signal, async () => constrain(await observe(signal), expected));
    },
    /** Explicit renewal. Re-observe inside the same lock before rotating.
     * An existing view must supply its observed family; initial reload can recover the
     * installed family without selecting any actor on the wire. */
    async renew(signal: AbortSignal, expected?: BrowserFamily): Promise<BrowserSessionState> {
      checkFamily(expected);
      return serial(signal, async () => {
        const observed = constrain(await observe(signal), expected);
        if (!observed.renewalRequired) return observed;
        const family = expected ?? observed.session ?? undefined;
        const renewed = await mutate(signal, async () => stateFrom(
          await browserSessionOwnerRequest(baseUrl, role, "renewBrowserSession", undefined, undefined, context(family)),
          role, true));
        if (!renewed.enabled || !renewed.session || renewed.renewalRequired) throw invalidMutation();
        return constrain(renewed, family, true);
      });
    },
    async requestCode(phone: string, signal: AbortSignal): Promise<string> {
      if (typeof phone !== "string" || normalizeYemeniMobile(phone) !== phone) throw new IdentityClientError(400, "INVALID_REQUEST");
      return serial(signal, async () => {
        await requireGuest(signal);
        return mutate(signal, () => issueCustomerPhoneChallenge(baseUrl, phone));
      });
    },
    async verify(ticket: string, code: string, signal: AbortSignal): Promise<BrowserIdentitySession> {
      validatePhoneProof(ticket, code);
      return serial(signal, async () => {
        await requireGuest(signal);
        const state = await mutate(signal, async () => stateFrom(
          await browserSessionOwnerRequest(baseUrl, role, "verifyBrowserPhoneSession", undefined, { ticket, code }),
          role, true));
        if (!state.enabled || !state.session || state.renewalRequired) throw invalidMutation();
        return state.session;
      });
    },
    /** Null denotes explicit recovery, not ordinary logout of a live actor. */
    async leave(signal: AbortSignal, expected: BrowserFamily | null): Promise<void> {
      checkFamily(expected ?? undefined);
      return serial(signal, async () => {
        const observed = constrain(await observe(signal), expected ?? undefined);
        if (!observed.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
        if (expected === null && observed.session !== null) throw changed();
        if (expected === null && !observed.renewalRequired) return;
        await mutate(signal, () => browserSessionOwnerRequest(
          baseUrl, role, "revokeBrowserSession", undefined, undefined, context(expected ?? undefined)));
      });
    },
  };
}

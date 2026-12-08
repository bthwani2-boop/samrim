import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import type { IdentityRole, VerifiedIdentitySession } from "./identity-evidence.ts";
import { createIdentityExpiryClock, identityReceiptClock, identitySessionClock, isIdentityCredential, isIdentityOwnerGrant, isOperatorActorId, sessionExpiryMilliseconds, sessionFrom } from "./identity-evidence.ts";
import { parseInitialOperatorOptions, parsePasskeyOptions, validAssertion, validInitialOperatorPayload } from "./operator-passkeys.ts";
import { canonicalOperatorPermissionCommand, type IdentityOperatorPermission, identityOperatorPermissions, type OperatorPermissionChange, type OperatorPermissionRevision, parseOperatorPermissionChange, parseOperatorPermissionReview } from "./operator-permission-evidence.ts";
import { type BrowserOwnerOperation, browserOwnerOperationAdmits, browserRoleOrigin } from "./owner-endpoint.ts";
import { IdentityClientError } from "./owner-response.ts";
import { captureIdentityFamilyContext, encodeFamilyContext, isIdentityFamilyId } from "./persistent-sessions.ts";
import { issueCustomerPhoneChallenge, normalizeYemeniMobile, validatePhoneProof } from "./phone-challenge.ts";
import { isIdentitySessionDenied } from "./sessions.ts";
import { browserSessionOwnerRequest } from "./transport.ts";

export type BrowserIdentitySession = Readonly<VerifiedIdentitySession & { familyId: string }>;
type BrowserFamily = Pick<BrowserIdentitySession, "actorId" | "familyId">;
export type BrowserOperatorWorkspaceAccess = Readonly<{
  session: BrowserIdentitySession;
  grants: readonly IdentityOperatorPermission[];
  originalOperator: boolean;
}>;
export type BrowserSessionState = Readonly<{
  enabled: boolean;
  session: BrowserIdentitySession | null;
  renewalRequired: boolean;
}>;

const grantLifetimeMs = 30_000;
const invalidRequest = () => new IdentityClientError(400, "INVALID_REQUEST");
const unavailable = () => new IdentityClientError(503, "OWNER_UNAVAILABLE");
const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");
const stale = () => new IdentityClientError(0, "OWNER_RESPONSE_STALE");
const changed = () => new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
const invalidReply = (mutation = false) => new IdentityClientError(502, mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");

/** Admit a detached browser receipt through the same Identity session and
 * family contracts used by the wire decoder. Owner grants still require
 * the live, exact family on every exchange. */
export function parseBrowserIdentitySession(value: unknown, admittedNow?: () => number): BrowserIdentitySession {
  const receipt = captureJsonRecord(value, ["actorId", "role", "sessionExpiresAt", "familyId"]);
  if (!receipt || !isIdentityFamilyId(receipt.familyId)) throw invalidReply();
  const { actorId, role, sessionExpiresAt, familyId } = receipt;
  const now = identityReceiptClock(value as object, admittedNow);
  const admitted = Object.freeze({ ...sessionFrom({ actorId, role, sessionExpiresAt }, now), familyId });
  identitySessionClock(admitted, now);
  return admitted;
}

function stateFrom(value: unknown, role: IdentityRole, now: () => number, mutation = false): BrowserSessionState {
  const state = captureJsonRecord(value, ["enabled", "session", "renewalRequired", "familyId"]);
  if (!state || typeof state.enabled !== "boolean" || typeof state.renewalRequired !== "boolean" ||
      (!state.enabled && (state.session !== null || state.renewalRequired))) throw invalidReply(mutation);
  let session: BrowserIdentitySession | null = null;
  if (state.session !== null) {
    const fields = captureJsonRecord(state.session, ["actorId", "role", "sessionExpiresAt"]);
    if (!fields) throw invalidReply(mutation);
    try { session = parseBrowserIdentitySession({ ...fields, familyId: state.familyId }, now); }
    catch { throw invalidReply(mutation); }
    const expiry = sessionExpiryMilliseconds(session.sessionExpiresAt);
    if (session.role !== role || expiry === null || expiry <= now()) throw invalidReply(mutation);
  } else if (state.familyId !== null) throw invalidReply(mutation);
  return Object.freeze({ enabled: state.enabled, session, renewalRequired: state.renewalRequired });
}

function constrain(state: BrowserSessionState, expected?: BrowserFamily, mutation = false): BrowserSessionState {
  if (expected && state.session &&
      (state.session.actorId !== expected.actorId || state.session.familyId !== expected.familyId)) {
    throw mutation ? invalidReply(true) : changed();
  }
  return state;
}

function issuedSession(state: BrowserSessionState, expected?: BrowserFamily): BrowserIdentitySession {
  if (!state.enabled || !state.session || state.renewalRequired) throw invalidReply(true);
  constrain(state, expected, true);
  return state.session;
}

/** A grant is never a renewed access receipt. Reuse the retained Identity
 * clock, and test the caller after observing it. The same final authority
 * admission governs the observed family, grant decoding and lock handoff. */
function requireCurrentGrantAuthority(expiresAt: number | null, now: () => number, signal: AbortSignal): void {
  if (signal.aborted) throw stale();
  const instant = now();
  if (signal.aborted) throw stale();
  if (expiresAt === null || !Number.isFinite(instant) || instant < 0 || expiresAt <= instant) throw invalidReply();
}

/** Detach and bound the owner receipt before release of the family lock.
 * The wall-based 30-second ceiling remains immutable; sample the original
 * Identity clock AFTER reading that ceiling, never before it. */
function grantFrom(value: unknown, session: BrowserIdentitySession, now: () => number, signal: AbortSignal) {
  const receipt = captureJsonRecord(value, ["grant", "expiresAt"]);
  if (!receipt) throw invalidReply();
  const { grant } = receipt;
  const expiresAt = sessionExpiryMilliseconds(receipt.expiresAt);
  const accessExpiry = sessionExpiryMilliseconds(session.sessionExpiresAt);
  const wall = Date.now();
  if (!isIdentityOwnerGrant(grant) || expiresAt === null || accessExpiry === null ||
      !Number.isSafeInteger(wall) || wall < 0 || wall > 8_640_000_000_000_000 ||
      expiresAt > Math.min(accessExpiry, wall + grantLifetimeMs)) throw invalidReply();
  requireCurrentGrantAuthority(expiresAt, now, signal);
  return Object.freeze({ grant, expiresAt });
}

/** Identity owns browser cookies and durable families. No application storage.
 * Credential-changing commands retain the native cross-tab lock through
 * bounded settlement, even if the initiating view departs. */
export function createBrowserIdentitySession(baseUrl: string, role: IdentityRole, initiatingSession?: BrowserIdentitySession) {
  const configured = () => browserRoleOrigin(baseUrl, role) !== null;
  // An owner exchange initiated by a verified receipt must share its clock.
  // Standalone admission (including guest recovery) owns a fresh visit clock.
  const initiating = initiatingSession === undefined ? undefined : parseBrowserIdentitySession(initiatingSession);
  if (initiating && initiating.role !== role) throw invalidRequest();
  const expiryNow = initiating ? identitySessionClock(initiating) : createIdentityExpiryClock();
  // One time basis for all browser session receipts, including Operator access
  // and grant issuance. This projection is never an authorization authority.
  const parseState = (value: unknown, mutation = false) => stateFrom(value, role, expiryNow, mutation);

  async function serial<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw stale();
    if (!configured() || typeof navigator === "undefined" || !navigator.locks) throw unavailable();
    return navigator.locks.request("bthwani." + role + ".session", { mode: "exclusive", signal }, async () => {
      if (signal.aborted) throw stale();
      return run();
    });
  }
  async function observe(signal: AbortSignal, family?: BrowserFamily): Promise<BrowserSessionState> {
    return constrain(parseState(await browserSessionOwnerRequest(baseUrl, role, "getBrowserSession", signal)), family);
  }
  // A successful mutation receipt is not proof that the browser installed
  // its cookies. Keep the role lock until one exact owner observation settles
  // the issued family and its earliest lifetime. Never replay the mutation.
  async function settleIssued(state: BrowserSessionState, signal: AbortSignal, expected?: BrowserFamily): Promise<BrowserIdentitySession> {
    const issued = issuedSession(state, expected);
    try {
      const current = await observe(signal, issued);
      if (signal.aborted || !current.enabled || !current.session || current.renewalRequired) throw unknown();
      const firstEnd = sessionExpiryMilliseconds(issued.sessionExpiresAt);
      const finalEnd = sessionExpiryMilliseconds(current.session.sessionExpiresAt);
      if (firstEnd === null || finalEnd === null || Math.min(firstEnd, finalEnd) <= expiryNow()) throw unknown();
      return parseBrowserIdentitySession({ ...current.session,
        sessionExpiresAt: firstEnd <= finalEnd ? issued.sessionExpiresAt : current.session.sessionExpiresAt }, expiryNow);
    } catch { throw unknown(); }
  }

  async function requireGuest(signal: AbortSignal) {
    const state = await observe(signal);
    if (!state.enabled) throw unavailable();
    if (state.session || state.renewalRequired) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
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

  return {
    configured,
    async readOperatorAccess(signal: AbortSignal, expected: BrowserFamily): Promise<BrowserOperatorWorkspaceAccess> {
      if (role !== "operator") throw invalidRequest();
      const family = captureIdentityFamilyContext(expected, role);
      return serial(signal, async () => {
        const raw = await browserSessionOwnerRequest(baseUrl, role, "getBrowserOperatorAccess", signal, undefined, encodeFamilyContext(family));
        const value = captureJsonRecord(raw, ["session", "familyId", "grants", "originalOperator"]);
        const grants = captureJsonArray(value?.grants, identityOperatorPermissions.length);
        if (!value || typeof value.originalOperator !== "boolean" || !grants ||
            new Set(grants).size !== grants.length ||
            !grants.every(grant => identityOperatorPermissions.some(permission => permission === grant))) throw invalidReply();
        const state = constrain(parseState({ enabled: true, session: value.session, familyId: value.familyId, renewalRequired: false }), family);
        if (!state.session) throw invalidReply();
        return Object.freeze({ session: state.session, grants: Object.freeze(grants as IdentityOperatorPermission[]), originalOperator: value.originalOperator });
      });
    },
    async reviewOperatorPermissions(signal: AbortSignal, expected: BrowserFamily, targetActorId: string): Promise<readonly OperatorPermissionRevision[]> {
      if (role !== "operator" || !isOperatorActorId(targetActorId)) throw invalidRequest();
      const family = captureIdentityFamilyContext(expected, role);
      return serial(signal, async () => {
        const raw = await browserSessionOwnerRequest(baseUrl, role, "reviewBrowserOriginalOperatorPermissions", signal, undefined, encodeFamilyContext(family), undefined, { actorId: targetActorId });
        const result = parseOperatorPermissionReview(raw, targetActorId);
        const current = await observe(signal, family);
        if (!current.enabled || !current.session || current.renewalRequired) throw changed();
        return result;
      });
    },
    async changeOperatorPermission(signal: AbortSignal, expected: BrowserFamily, targetActorId: string, permission: IdentityOperatorPermission, command: OperatorPermissionChange): Promise<OperatorPermissionRevision> {
      const input = canonicalOperatorPermissionCommand(command);
      if (role !== "operator" || !input || !isOperatorActorId(targetActorId) || !identityOperatorPermissions.includes(permission)) throw invalidRequest();
      const family = captureIdentityFamilyContext(expected, role);
      return serial(signal, () => mutate(signal, async () => {
        const raw = await browserSessionOwnerRequest(baseUrl, role, "manageBrowserOriginalOperatorPermission", undefined, input, encodeFamilyContext(family), undefined, { actorId: targetActorId, permission });
        const receipt = parseOperatorPermissionChange(raw, targetActorId, permission, input);
        try {
          const current = await observe(signal, family);
          if (!current.enabled || !current.session || current.renewalRequired) throw unknown();
          return receipt;
        } catch { throw unknown(); }
      }));
    },
    async authorizeOwner(signal: AbortSignal, expected: BrowserFamily, operation: BrowserOwnerOperation) {
      if (!browserOwnerOperationAdmits(operation, role)) throw invalidRequest();
      const family = captureIdentityFamilyContext(expected, role);
      const grant = await serial(signal, async () => {
        const state = await observe(signal, family);
        if (!state.enabled) throw unavailable();
        if (!state.session || state.renewalRequired) throw changed();
        requireCurrentGrantAuthority(sessionExpiryMilliseconds(state.session.sessionExpiresAt), expiryNow, signal);
        const receipt = await browserSessionOwnerRequest(baseUrl, role, "issueBrowserOwnerGrant", signal, undefined, encodeFamilyContext(family), operation);
        return grantFrom(receipt, state.session, expiryNow, signal);
      });
      // Lock completion can be delayed independently of the HTTP exchange.
      // Do not publish a detached grant after cancellation or elapsed expiry.
      if (!configured()) throw unavailable();
      requireCurrentGrantAuthority(grant.expiresAt, expiryNow, signal);
      return grant;
    },
    async observe(signal: AbortSignal, expected?: BrowserFamily) {
      const family = expected === undefined ? undefined : captureIdentityFamilyContext(expected, role);
      return serial(signal, () => observe(signal, family));
    },
    /** Only initial reload can recover an installed unobserved family. */
    async renew(signal: AbortSignal, expected?: BrowserFamily) {
      const family = expected === undefined ? undefined : captureIdentityFamilyContext(expected, role);
      return serial(signal, async () => {
        const observed = await observe(signal, family);
        if (!observed.renewalRequired) return observed;
        const bound = family ?? observed.session ?? undefined;
        return mutate(signal, async () => {
          let renewed: BrowserSessionState;
          try {
            renewed = parseState(await browserSessionOwnerRequest(baseUrl, role, "renewBrowserSession", undefined, undefined,
              bound ? encodeFamilyContext(bound) : undefined), true);
          } catch (error) {
            // Identity clears denied cookies only after independently denying
            // the access credential. Confirm the resulting guest state under
            // the same role lock; never retry rotation or adopt a replacement.
            if (family || !isIdentitySessionDenied(error) || signal.aborted) throw error;
            const after = await observe(signal);
            if (!after.enabled || after.session || after.renewalRequired) throw error;
            return after;
          }
          const session = await settleIssued(renewed, signal, bound);
          return Object.freeze({ enabled: true, session, renewalRequired: false });
        });
      });
    },
    async requestCode(phone: string, signal: AbortSignal): Promise<string> {
      if (role === "operator" || typeof phone !== "string" || normalizeYemeniMobile(phone) !== phone) throw invalidRequest();
      return serial(signal, async () => {
        await requireGuest(signal);
        return mutate(signal, () => issueCustomerPhoneChallenge(baseUrl, phone));
      });
    },
    async verify(ticket: string, code: string, signal: AbortSignal): Promise<BrowserIdentitySession> {
      if (role === "operator") throw invalidRequest();
      validatePhoneProof(ticket, code);
      return serial(signal, async () => {
        await requireGuest(signal);
        return mutate(signal, async () => settleIssued(parseState(
          await browserSessionOwnerRequest(baseUrl, role, "verifyBrowserPhoneSession", undefined, { ticket, code }), true), signal));
      });
    },
    async beginEnrollment(mode: "initial" | "recovery", proof: string, signal: AbortSignal) {
      if (role !== "operator" || (mode !== "initial" && mode !== "recovery") || !isIdentityCredential(proof)) throw invalidRequest();
      return serial(signal, async () => {
        await requireGuest(signal);
        return mutate(signal, async () => {
          const operation = mode === "initial" ? "beginBrowserOperatorBootstrap" : "beginBrowserOperatorRecovery";
          const options = parseInitialOperatorOptions(await browserSessionOwnerRequest(baseUrl, role, operation, undefined, { proof }), mode);
          if (!options) throw invalidReply(true);
          return options;
        });
      });
    },
    async finishEnrollment(mode: "initial" | "recovery", input: unknown, signal: AbortSignal): Promise<void> {
      if (role !== "operator" || (mode !== "initial" && mode !== "recovery") || !validInitialOperatorPayload(input, true)) throw invalidRequest();
      let captured: { proof: string; ceremonyId: string; credential: Record<string, unknown> };
      try {
        const text = JSON.stringify(input);
        if (new TextEncoder().encode(text).byteLength > 65536) throw invalidRequest();
        captured = JSON.parse(text);
        if (!validInitialOperatorPayload(captured, true)) throw invalidRequest();
      } catch { throw invalidRequest(); }
      return serial(signal, async () => {
        await requireGuest(signal);
        await mutate(signal, async () => {
          const operation = mode === "initial" ? "finishBrowserOperatorBootstrap" : "finishBrowserOperatorRecovery";
          const receipt = await browserSessionOwnerRequest(baseUrl, role, operation, undefined, captured);
          const field = mode === "initial" ? "registered" : "recovered";
          if (captureJsonRecord(receipt, [field])?.[field] !== true) throw invalidReply(true);
        });
      });
    },
    async beginPasskey(signal: AbortSignal) {
      if (role !== "operator") throw invalidRequest();
      return serial(signal, async () => {
        await requireGuest(signal);
        return mutate(signal, async () => {
          const options = parsePasskeyOptions(await browserSessionOwnerRequest(baseUrl, role, "beginBrowserOperatorPasskey"));
          if (!options) throw invalidReply(true);
          return options;
        });
      });
    },
    async verifyPasskey(assertion: unknown, signal: AbortSignal): Promise<BrowserIdentitySession> {
      if (role !== "operator" || !validAssertion(assertion)) throw invalidRequest();
      // Detach the signed JSON before waiting for the cross-tab lock.
      let proof: unknown;
      try {
        const body = JSON.stringify(assertion);
        if (new TextEncoder().encode(body).byteLength > 65536) throw invalidRequest();
        proof = JSON.parse(body);
      } catch { throw invalidRequest(); }
      if (!validAssertion(proof)) throw invalidRequest();
      const captured = proof;
      return serial(signal, async () => {
        await requireGuest(signal);
        return mutate(signal, async () => {
          const state = parseState(await browserSessionOwnerRequest(baseUrl, role, "finishBrowserOperatorPasskey", undefined, captured), true);
          return settleIssued(state, signal);
        });
      });
    },
    /** Null denotes explicit recovery, never ordinary logout of a live actor. */
    async leave(signal: AbortSignal, expected: BrowserFamily | null): Promise<void> {
      const family = expected === null ? undefined : captureIdentityFamilyContext(expected, role);
      return serial(signal, async () => {
        const observed = await observe(signal, family);
        if (!observed.enabled) throw unavailable();
        if (expected === null && observed.session !== null) throw changed();
        if (expected === null && !observed.renewalRequired) return;
        await mutate(signal, () => browserSessionOwnerRequest(
          baseUrl, role, "revokeBrowserSession", undefined, undefined, family ? encodeFamilyContext(family) : undefined));
      });
    },
  };
}

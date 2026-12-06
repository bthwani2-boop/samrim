import { type CaptainStanding, captainStandingFrom, readBrowserCaptainStanding } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError, identitySessionExpiryMilliseconds, parseBrowserIdentitySession, parseVerifiedIdentitySession } from "@bthwani/identity";
import { type CaptainSessionView, captainSessionClock } from "./captain-session.ts";
import { captainOwnerConfiguration } from "./owner-configuration.ts";

const { identityOrigin, dshOrigin } = captainOwnerConfiguration("web");

// Retain the initiating receipt and time basis through all owner observations.
export async function withCurrentBrowserCaptain<T extends { actorId: string }>(
  signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView, familyId: string | undefined,
  mutation: boolean, action: (session: BrowserIdentitySession) => Promise<{ value: T; expiresAt: number }>,
) {
  signal.throwIfAborted();
  const changed = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
  let initiating: BrowserIdentitySession, standing: CaptainStanding;
  try {
    initiating = parseBrowserIdentitySession({ ...parseVerifiedIdentitySession(session), familyId });
    standing = captainStandingFrom(expected, initiating.actorId);
  } catch { throw changed(); }
  if (initiating.role !== "captain") throw changed();
  const now = captainSessionClock(session);
  const initialExpiry = identitySessionExpiryMilliseconds(initiating.sessionExpiresAt);
  const { actorId, version } = standing;
  function requireLifetime(): number {
    signal.throwIfAborted();
    if (initialExpiry === null || initialExpiry <= now()) throw changed();
    return initialExpiry;
  }
  async function verify() {
    requireLifetime();
    const result = await readBrowserCaptainStanding(identityOrigin, dshOrigin, initiating, signal);
    if (result.value.actorId !== actorId || result.value.version !== version || result.value.status !== "APPROVED") throw changed();
    const expiresAt = Math.min(requireLifetime(), result.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) throw changed();
    return expiresAt;
  }
  const before = await verify();
  requireLifetime();
  try {
    const result = await action(initiating);
    const after = await verify();
    const expiresAt = Math.min(requireLifetime(), before, result.expiresAt, after);
    if (result.value.actorId !== actorId || !Number.isFinite(expiresAt) || expiresAt <= now()) throw changed();
    return { value: result.value, expiresAt };
  } catch (error) {
    if (mutation) throw new IdentityClientError(503, "OPERATION_RESULT_UNKNOWN");
    throw error;
  }
}

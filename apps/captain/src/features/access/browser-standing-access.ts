import { type CaptainStanding, captainStandingFrom, readBrowserCaptainStanding, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError, parseBrowserIdentitySession, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { type CaptainSessionView, captureCaptainSession } from "./captain-session.ts";

const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);

// Retain the initiating receipt and time basis through all owner observations.
export async function withCurrentBrowserCaptain<T extends { actorId: string }>(
  signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView | null, familyId: string | undefined,
  mutation: boolean, action: (session: BrowserIdentitySession) => Promise<{ value: T; expiresAt: number }>,
) {
  signal.throwIfAborted();
  const changed = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
  const evidence = captureCaptainSession(session);
  if (!evidence) throw changed();
  let initiating: BrowserIdentitySession, standing: CaptainStanding;
  try {
    initiating = parseBrowserIdentitySession({ ...evidence.session, familyId }, evidence.now);
    standing = captainStandingFrom(expected, initiating.actorId);
  } catch { throw changed(); }
  const { expiresAt: initialExpiry, now } = evidence;
  const { actorId, version } = standing;
  function requireLifetime(): number {
    signal.throwIfAborted();
    if (initialExpiry <= now()) throw changed();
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

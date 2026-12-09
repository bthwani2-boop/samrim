import { type CaptainStanding, captainStandingFrom, DshPublicError, readBrowserCaptainStanding, resolveDshBrowserOrigin, settleDshOwnerRefusal } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError, parseBrowserIdentitySession, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { type CaptainSessionView, captureCaptainSession } from "./captain-session.ts";

const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);

// Retain the initiating receipt and time basis through every owner observation.
// The DSH browser SDK proves wire and family settlement; Captain additionally
// confirms the same approved standing before delivering either outcome.
export async function withCurrentBrowserCaptain<T extends { actorId: string }>(
  signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView | null, familyId: string | undefined,
  mutation: boolean, action: (session: BrowserIdentitySession) => Promise<{ value: T; expiresAt: number }>,
) {
  signal.throwIfAborted();
  const changed = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
  const unknown = () => new IdentityClientError(503, "OPERATION_RESULT_UNKNOWN");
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
  let outcome: { ok: true; receipt: { value: T; expiresAt: number } } | { ok: false; refusal: DshPublicError; expiresAt: number };
  try {
    outcome = { ok: true, receipt: await action(initiating) };
  } catch (cause) {
    if (!mutation) throw cause;
    if (!(cause instanceof DshPublicError) || cause.settledExpiresAt === undefined) throw unknown();
    const refusal = settleDshOwnerRefusal(cause, Math.min(initialExpiry, before, cause.settledExpiresAt));
    if (!refusal || refusal.settledExpiresAt === undefined) throw unknown();
    outcome = { ok: false, refusal, expiresAt: refusal.settledExpiresAt };
  }

  let expiresAt: number;
  try {
    const after = await verify();
    expiresAt = Math.min(requireLifetime(), before, outcome.ok ? outcome.receipt.expiresAt : outcome.expiresAt, after);
    if ((outcome.ok && outcome.receipt.value.actorId !== actorId) || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) throw changed();
  } catch (cause) {
    if (mutation) throw unknown();
    throw cause;
  }
  if (!outcome.ok) {
    const refusal = settleDshOwnerRefusal(outcome.refusal, expiresAt);
    if (!refusal || refusal.settledExpiresAt === undefined || refusal.settledExpiresAt <= now()) throw unknown();
    throw refusal;
  }
  return { value: outcome.receipt.value, expiresAt };
}

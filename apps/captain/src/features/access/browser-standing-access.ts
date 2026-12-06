import { type CaptainStanding, readBrowserCaptainStanding } from "@bthwani/dsh";
import { type BrowserIdentitySession, createIdentityExpiryClock, IdentityClientError } from "@bthwani/identity";
import type { CaptainSessionView } from "./captain-session.ts";
import { captainOwnerConfiguration } from "./owner-configuration.ts";

const { identityOrigin, dshOrigin } = captainOwnerConfiguration("web");

// A browser operation is admitted by its initiating Identity family and
// the exact approved DSH standing. No native bearer or application relay.
export async function withCurrentBrowserCaptain<T extends { actorId: string }>(
  signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView, familyId: string | undefined,
  mutation: boolean, action: (session: BrowserIdentitySession) => Promise<{ value: T; expiresAt: number }>,
) {
  const now = createIdentityExpiryClock();
  signal.throwIfAborted();
  const changed = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
  if (!familyId || session.role !== "captain" || expected.actorId !== session.actorId ||
      expected.status !== "APPROVED" || !Number.isSafeInteger(expected.version) || expected.version < 1) throw changed();
  const initiating: BrowserIdentitySession = Object.freeze({ ...session, familyId });
  const { actorId, version } = expected;
  async function verify() {
    signal.throwIfAborted();
    const result = await readBrowserCaptainStanding(identityOrigin, dshOrigin, initiating, signal);
    if (result.value.actorId !== actorId || result.value.version !== version || result.value.status !== "APPROVED") throw changed();
    signal.throwIfAborted();
    return result.expiresAt;
  }
  const before = await verify();
  if (!Number.isFinite(before) || before <= now()) throw changed();
  try {
    const result = await action(initiating);
    const after = await verify();
    const expiresAt = Math.min(before, result.expiresAt, after);
    if (result.value.actorId !== actorId || !Number.isFinite(expiresAt) || expiresAt <= now()) throw changed();
    signal.throwIfAborted();
    return { value: result.value, expiresAt };
  } catch (error) {
    if (mutation) throw new IdentityClientError(503, "OPERATION_RESULT_UNKNOWN");
    throw error;
  }
}

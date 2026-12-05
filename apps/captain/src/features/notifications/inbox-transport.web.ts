import { type CaptainStanding, createBrowserActorNotifications, readBrowserCaptainStanding } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError } from "@bthwani/identity";
import { captainBrowserOwnerConfiguration } from "../access/browser-owner-configuration.ts";
import type { CaptainSessionView } from "../access/captain-session";

const { identityOrigin, dshOrigin } = captainBrowserOwnerConfiguration;

async function withCurrentStanding<T extends { actorId: string }>(signal: AbortSignal, expected: CaptainStanding,
  session: CaptainSessionView, familyId: string | undefined, mutation: boolean,
  action: (inbox: ReturnType<typeof createBrowserActorNotifications>) => Promise<{ value: T; expiresAt: number }>) {
  const changed = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
  if (!familyId || session.role !== "captain" || expected.actorId !== session.actorId ||
      expected.status !== "APPROVED" || !Number.isSafeInteger(expected.version) || expected.version < 1) throw changed();
  const initiating: BrowserIdentitySession = Object.freeze({ ...session, familyId });
  const { actorId, version } = expected;
  async function verify() {
    const result = await readBrowserCaptainStanding(identityOrigin, dshOrigin, initiating, signal);
    if (result.value.actorId !== actorId || result.value.version !== version || result.value.status !== "APPROVED") throw changed();
    signal.throwIfAborted();
    return result.expiresAt;
  }
  const before = await verify();
  const inbox = createBrowserActorNotifications(identityOrigin, dshOrigin, initiating);
  try {
    const result = await action(inbox);
    const after = await verify();
    const expiresAt = Math.min(before, result.expiresAt, after);
    if (result.value.actorId !== actorId || expiresAt <= Date.now()) throw changed();
    signal.throwIfAborted();
    return { value: result.value, expiresAt };
  } catch (error) {
    if (mutation) throw new IdentityClientError(503, "OPERATION_RESULT_UNKNOWN");
    throw error;
  }
}
export async function readCaptainNotifications(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, after?: string) {
  return withCurrentStanding(signal, expected, session, familyId, false, inbox => inbox.list(signal, after));
}
export async function acknowledgeCaptainNotification(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, id: string) {
  return withCurrentStanding(signal, expected, session, familyId, true, inbox => inbox.acknowledge(signal, id));
}

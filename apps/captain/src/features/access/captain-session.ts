import { createIdentityExpiryClock, identitySessionExpiryMilliseconds, parseVerifiedIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";

/** Detached presentation evidence; only Identity decides session authority. */
export type CaptainSessionView = Readonly<VerifiedIdentitySession & { role: "captain" }>;
type Evidence = Readonly<{ session: CaptainSessionView; expiresAt: number; now: () => number }>;

// The admitted receipt retains its original clock even when a consumer
// captures a detached copy. No new wall-time anchor can revive old evidence.
const sessionClocks = new WeakMap<CaptainSessionView, () => number>();
export function captainSessionClock(session: CaptainSessionView): () => number {
  let now = sessionClocks.get(session);
  if (!now) {
    now = createIdentityExpiryClock();
    sessionClocks.set(session, now);
  }
  return now;
}

export function captureCaptainSession(value: unknown, admittedNow?: () => number): Evidence | null {
  try {
    const parsed = parseVerifiedIdentitySession(value);
    if (parsed.role !== "captain") return null;
    const session = parsed as CaptainSessionView;
    const source = value as CaptainSessionView;
    const now = sessionClocks.get(source) ?? admittedNow ?? captainSessionClock(source);
    const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    if (expiresAt === null || expiresAt <= now()) return null;
    sessionClocks.set(session, now);
    return Object.freeze({ session, expiresAt, now });
  } catch {
    return null;
  }
}

export function hasActiveCaptainSession(value: unknown): value is CaptainSessionView {
  // A predicate must not establish an unrelated clock on unadmitted data.
  return captureCaptainSession(value, Date.now) !== null;
}

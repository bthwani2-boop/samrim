import { identitySessionClock, identitySessionExpiryMilliseconds, parseVerifiedIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";

/** Detached presentation evidence; only Identity decides session authority. */
export type CaptainSessionView = Readonly<VerifiedIdentitySession & { role: "captain" }>;
type Evidence = Readonly<{ session: CaptainSessionView; expiresAt: number; now: () => number }>;

export function captureCaptainSession(value: unknown, admittedNow?: () => number): Evidence | null {
  try {
    if (value === null || typeof value !== "object") return null;
    const now = identitySessionClock(value as CaptainSessionView, admittedNow);
    if (!Number.isFinite(now())) return null;
    const parsed = parseVerifiedIdentitySession(value);
    if (parsed.role !== "captain") return null;
    const session = parsed as CaptainSessionView;
    const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    const observed = now();
    if (expiresAt === null || !Number.isFinite(observed) || expiresAt <= observed) return null;
    identitySessionClock(session, now);
    return Object.freeze({ session, expiresAt, now });
  } catch {
    return null;
  }
}

export function hasActiveCaptainSession(value: unknown): value is CaptainSessionView {
  return captureCaptainSession(value) !== null;
}

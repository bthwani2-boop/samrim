import { createIdentityExpiryClock, parseVerifiedIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";

/** Presentation check for an Identity-verified session; never an authentication authority. */
export type CaptainSessionView = Readonly<VerifiedIdentitySession & { role: "captain" }>;

export function hasActiveCaptainSession(value: unknown): value is CaptainSessionView {
  try {
    return parseVerifiedIdentitySession(value).role === "captain";
  } catch {
    return false;
  }
}

// Preserve each detached receipt's original time basis through all consumers.
const sessionClocks = new WeakMap<CaptainSessionView, () => number>();
export function captainSessionClock(session: CaptainSessionView, admittedNow?: () => number): () => number {
  let now = sessionClocks.get(session);
  if (!now) {
    now = admittedNow ?? createIdentityExpiryClock();
    sessionClocks.set(session, now);
  }
  return now;
}

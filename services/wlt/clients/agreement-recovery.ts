import { captureJsonArray } from "@bthwani/http-json";

// Shared WLT client recovery record format; not a financial authority.
// Each surface retains its published scope and fingerprint serialization.
// The operation ID is allocated only when no persisted record exists.
const fingerprintPattern = /^[a-f0-9]{64}$/u;
const recordPattern = /^([a-f0-9]{64}):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/u;

export function isAgreementRecoveryFingerprint(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && fingerprintPattern.test(value);
}

type Recovery = Readonly<{ operationId: string; record: string | null }>;

// Capture canonical and historical fingerprints once, before any storage
// effect. Later caller mutations cannot select another operation identity.
function admitFingerprints(value: unknown): readonly string[] | null {
  const candidates = captureJsonArray(value, Number.MAX_SAFE_INTEGER, 1);
  if (!candidates?.every(isAgreementRecoveryFingerprint)) return null;
  return Object.freeze(candidates);
}

function resolveAdmitted(saved: string | null, candidates: readonly string[],
  createOperationId: () => string): Recovery | null {
  const [canonical] = candidates;
  if (canonical === undefined) return null;
  if (saved !== null) {
    if (typeof saved !== "string") return null;
    const [matched, fingerprint, operationId] = recordPattern.exec(saved) ?? [];
    if (matched !== saved || !fingerprint || !operationId || !candidates.includes(fingerprint)) return null;
    return Object.freeze({ operationId, record: null });
  }
  const operationId = createOperationId();
  if (typeof operationId !== "string") return null;
  const record = canonical + ":" + operationId;
  return recordPattern.exec(record)?.[0] === record ? Object.freeze({ operationId, record }) : null;
}

type Claim = Readonly<{ outcome: "CONFIRMED"; operationId: string } | { outcome: "UNCONFIRMED" | "NOT_ADMITTED" }>;
const notAdmitted: Claim = Object.freeze({ outcome: "NOT_ADMITTED" });
const unconfirmed: Claim = Object.freeze({ outcome: "UNCONFIRMED" });

// Called under the surface's original lock. WLT owns the complete claim
// lifecycle; platform storage remains at the consuming surface. Every
// external operation has a current admission before it starts and after
// it returns. Withdrawal ends this claim without clearing a possibly
// persisted operation identity; a later admitted claim reconciles it.
export async function claimAgreementRecovery(
  fingerprints: readonly string[], createOperationId: () => string,
  read: () => Promise<string | null>, write: (record: string) => Promise<void>,
  admitted: () => boolean,
): Promise<Claim> {
  const candidates = admitFingerprints(fingerprints);
  if (!candidates) return unconfirmed;
  if (admitted() !== true) return notAdmitted;

  const saved = await read();
  if (admitted() !== true) return notAdmitted;
  const recovery = resolveAdmitted(saved, candidates, createOperationId);
  // Allocation is external code, even though it is synchronous.
  if (admitted() !== true) return notAdmitted;
  if (!recovery) return unconfirmed;

  const current = await read();
  if (admitted() !== true) return notAdmitted;
  if (current !== saved) return unconfirmed;
  if (recovery.record !== null) {
    await write(recovery.record);
    if (admitted() !== true) return notAdmitted;
  }

  const persisted = await read();
  if (admitted() !== true) return notAdmitted;
  if (persisted !== (recovery.record ?? saved)) return unconfirmed;
  return Object.freeze({ outcome: "CONFIRMED", operationId: recovery.operationId });
}

import { captureJsonArray } from "@bthwani/http-json";

// Shared WLT client recovery record format; not a financial authority.
// Each surface retains its published scope and fingerprint serialization.
// The operation ID is allocated only when no persisted record exists.
const fingerprintPattern = /^[a-f0-9]{64}$/u;
const recordPattern = /^([a-f0-9]{64}):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/u;

export function isAgreementRecoveryFingerprint(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && fingerprintPattern.test(value);
}

export function resolveAgreementRecovery(saved: string | null, fingerprints: readonly string[],
  createOperationId: () => string): Readonly<{ operationId: string; record: string | null }> | null {
  // Use the existing exact sequence boundary for both canonical and
  // historical fingerprint candidates. Never invoke caller array methods
  // or resolve a stored identity from inherited, missing or accessor data.
  const candidates = captureJsonArray(fingerprints, Number.MAX_SAFE_INTEGER, 1);
  if (!candidates || !candidates.every(isAgreementRecoveryFingerprint)) return null;
  const [canonical] = candidates;
  if (canonical === undefined) return null;
  if (saved !== null) {
    if (typeof saved !== "string") return null;
    const [matched, fingerprint, operationId] = recordPattern.exec(saved) ?? [];
    if (matched !== saved || !fingerprint || !operationId || !candidates.includes(fingerprint)) return null;
    return { operationId, record: null };
  }
  const operationId = createOperationId();
  if (typeof operationId !== "string") return null;
  const record = canonical + ":" + operationId;
  return recordPattern.exec(record)?.[0] === record ? { operationId, record } : null;
}

// Called under the surface's original lock. WLT owns the recovery format
// and its admission; platform storage remains at the consuming surface.
export async function claimAgreementRecovery(
  fingerprints: readonly string[], createOperationId: () => string,
  read: () => Promise<string | null>, write: (record: string) => Promise<void>,
  admitted: () => boolean,
): Promise<Readonly<{ outcome: "CONFIRMED"; operationId: string } | { outcome: "UNCONFIRMED" | "NOT_ADMITTED" }>> {
  const saved = await read();
  if (!admitted()) return { outcome: "NOT_ADMITTED" };
  const recovery = resolveAgreementRecovery(saved, fingerprints, createOperationId);
  if (!recovery) return { outcome: "UNCONFIRMED" };
  const current = await read();
  if (!admitted()) return { outcome: "NOT_ADMITTED" };
  if (current !== saved) return { outcome: "UNCONFIRMED" };
  if (recovery.record !== null) await write(recovery.record);
  const persisted = await read();
  if (!admitted()) return { outcome: "NOT_ADMITTED" };
  if (persisted !== (recovery.record ?? saved)) return { outcome: "UNCONFIRMED" };
  return { outcome: "CONFIRMED", operationId: recovery.operationId };
}

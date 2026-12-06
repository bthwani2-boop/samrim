import { exactArray } from "./validation.ts";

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
  let candidates: unknown[];
  try {
    candidates = exactArray(fingerprints, 1, Number.MAX_SAFE_INTEGER);
  } catch {
    return null;
  }
  if (!candidates.every(isAgreementRecoveryFingerprint)) return null;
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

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
  const [canonical] = fingerprints;
  if (!canonical || !fingerprints.every(isAgreementRecoveryFingerprint)) return null;
  if (saved !== null) {
    if (typeof saved !== "string") return null;
    const [matched, fingerprint, operationId] = recordPattern.exec(saved) ?? [];
    if (matched !== saved || !fingerprint || !operationId || !fingerprints.includes(fingerprint)) return null;
    return { operationId, record: null };
  }
  const operationId = createOperationId();
  if (typeof operationId !== "string") return null;
  const record = `${canonical}:${operationId}`;
  return recordPattern.exec(record)?.[0] === record ? { operationId, record } : null;
}

/** Opaque recovery metadata shared by Store and employee registration. */
export type PendingRegistration = Readonly<{
  fingerprint: string;
  operationId: string;
}>;
export type RegistrationAttempt = PendingRegistration & { readonly settled?: true };

const fingerprintPattern = /^[a-f0-9]{64}$/;
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Only absent storage admits a fresh generation; malformed storage fails closed. */
export function parseRegistrationAttempt(raw: string | null): RegistrationAttempt | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid registration recovery metadata");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid registration recovery metadata");
  }
  const record = value as Record<string, unknown>;
  const settled = Object.hasOwn(record, "settled");
  if (Object.keys(record).length !== (settled ? 3 : 2) ||
      !Object.hasOwn(record, "fingerprint") || !Object.hasOwn(record, "operationId") ||
      typeof record.fingerprint !== "string" || !fingerprintPattern.test(record.fingerprint) ||
      typeof record.operationId !== "string" || !operationIdPattern.test(record.operationId) ||
      (settled && record.settled !== true)) {
    throw new Error("Invalid registration recovery metadata");
  }
  const pending = { fingerprint: record.fingerprint, operationId: record.operationId };
  return settled ? { ...pending, settled: true } : pending;
}

export function sameRegistrationGeneration(a: RegistrationAttempt | null, b: RegistrationAttempt | null): boolean {
  return a === null || b === null ? a === b :
    a.operationId === b.operationId && a.fingerprint === b.fingerprint && a.settled === b.settled;
}

/** Opaque recovery metadata shared by Store and employee registration. */
export type PendingRegistration = Readonly<{
  fingerprint: string;
  operationId: string;
}>;
export type RegistrationAttempt = PendingRegistration & { readonly settled?: true };

const fingerprintPattern = /^[a-f0-9]{64}$/;
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maximumStoredLength = JSON.stringify({
  fingerprint: "a".repeat(64), operationId: "00000000-0000-4000-8000-000000000000", settled: true,
}).length;

function invalidMetadata(): never {
  throw new Error("Invalid registration recovery metadata");
}

/** Only absent storage admits a fresh generation. All current and historical
 * writers serialize this bounded ASCII record with JSON.stringify. Require
 * that exact representation, including any original member order, so native
 * JSON last-member-wins cannot disguise ambiguous durable operation identity.
 */
export function parseRegistrationAttempt(raw: string | null): RegistrationAttempt | null {
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.length > maximumStoredLength) invalidMetadata();
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { invalidMetadata(); }
  if (!value || typeof value !== "object" || Array.isArray(value) || JSON.stringify(value) !== raw) {
    invalidMetadata();
  }

  const record = value as Record<string, unknown>;
  const { fingerprint, operationId } = record;
  if (!Object.hasOwn(record, "fingerprint") || !Object.hasOwn(record, "operationId") ||
      typeof fingerprint !== "string" || !fingerprintPattern.test(fingerprint) ||
      typeof operationId !== "string" || !operationIdPattern.test(operationId)) invalidMetadata();

  const pending = { fingerprint, operationId };
  if (Object.hasOwn(record, "settled")) {
    if (Object.keys(record).length !== 3 || record.settled !== true) invalidMetadata();
    return { ...pending, settled: true };
  }
  if (Object.keys(record).length !== 2) invalidMetadata();
  return pending;
}

export function sameRegistrationGeneration(a: RegistrationAttempt | null, b: RegistrationAttempt | null): boolean {
  if (a === null || b === null) return a === b;
  return a.operationId === b.operationId && a.fingerprint === b.fingerprint && a.settled === b.settled;
}

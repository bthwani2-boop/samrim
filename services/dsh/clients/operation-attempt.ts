import { captureJsonRecord } from "@bthwani/http-json";

/** Opaque DSH operation identity and fingerprint shared by registration, Store commands and checkout recovery. */
export type PendingOperationAttempt = Readonly<{
  fingerprint: string;
  operationId: string;
}>;
export type OperationAttempt = PendingOperationAttempt & { readonly settled?: true };

const fingerprintPattern = /^[a-f0-9]{64}$/;
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maximumStoredLength = JSON.stringify({
  fingerprint: "a".repeat(64), operationId: "00000000-0000-4000-8000-000000000000", settled: true,
}).length;

function invalidMetadata(): never {
  throw new Error("Invalid operation recovery metadata");
}

/** Only absent storage admits a fresh generation. All current and historical
 * writers serialize this bounded ASCII record with JSON.stringify. Require
 * that exact representation, including any original member order, so native
 * JSON last-member-wins cannot disguise ambiguous durable operation identity.
 */
export function parseOperationAttempt(raw: string | null): OperationAttempt | null {
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.length > maximumStoredLength) invalidMetadata();
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { invalidMetadata(); }
  if (!value || typeof value !== "object" || Array.isArray(value) || JSON.stringify(value) !== raw) {
    invalidMetadata();
  }

  return captureOperationAttempt(value);
}

/** Detach an exact generation before comparison or asynchronous storage. */
export function captureOperationAttempt(value: unknown): OperationAttempt | null {
  if (value === null) return null;
  const record = captureJsonRecord(value, ["fingerprint", "operationId"], ["settled"]);
  if (!record) invalidMetadata();
  const { fingerprint, operationId } = record;
  if (typeof fingerprint !== "string" || fingerprint.length !== 64 || !fingerprintPattern.test(fingerprint) ||
      typeof operationId !== "string" || operationId.length !== 36 || !operationIdPattern.test(operationId)) invalidMetadata();
  if (Object.hasOwn(record, "settled")) {
    if (record.settled !== true) invalidMetadata();
    return Object.freeze({ fingerprint, operationId, settled: true });
  }
  return Object.freeze({ fingerprint, operationId });
}

export function sameOperationGeneration(a: OperationAttempt | null, b: OperationAttempt | null): boolean {
  try {
    const left = captureOperationAttempt(a), right = captureOperationAttempt(b);
    if (left === null || right === null) return left === right;
    return left.operationId === right.operationId && left.fingerprint === right.fingerprint && left.settled === right.settled;
  } catch {
    return false;
  }
}

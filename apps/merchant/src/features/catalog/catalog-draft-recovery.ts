import { isPublicId } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";

export type DraftMode = "private" | "edit" | "shared";
export type DraftAttempt = Readonly<{
  operationId: string;
  fingerprint: string;
  expectedVersion: number | null;
  variantId?: string;
}>;

// Preserve the existing private/edit keys and fingerprints for outstanding
// attempts; shared selection owns a separate Store-level recovery slot.
export function draftRecoveryScope(actorId: string, storeId: string, mode: DraftMode, draftId?: string): string {
  return JSON.stringify([actorId, storeId, mode === "shared" ? "shared" : draftId ?? null]);
}

export function draftRecoveryPayload(mode: DraftMode, name: string, priceYer: string, stockUnits: number,
  expectedVersion: number | null, variantId?: string): string {
  if (mode === "shared") {
    if (!isPublicId(variantId) || expectedVersion !== null) throw new Error("Invalid shared draft recovery");
    return JSON.stringify(["shared", variantId, name, priceYer, stockUnits]);
  }
  return JSON.stringify([name, priceYer, stockUnits, expectedVersion]);
}

export function parseDraftAttempt(raw: string | null, mode: DraftMode): DraftAttempt | null {
  if (raw === null) return null;
  const record: unknown = parseJSONDocument(raw, "integer");
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid draft recovery metadata");
  const value = record as Record<string, unknown>;
  const keys = mode === "shared" ? ["operationId", "fingerprint", "expectedVersion", "variantId"] :
    ["operationId", "fingerprint", "expectedVersion"];
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key)) ||
    typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
    typeof value.operationId !== "string" || !/^[A-Za-z0-9._-]{8,128}$/.test(value.operationId) ||
    (mode === "edit" ? typeof value.expectedVersion !== "number" || !Number.isSafeInteger(value.expectedVersion) ||
      value.expectedVersion < 1 || value.expectedVersion >= Number.MAX_SAFE_INTEGER : value.expectedVersion !== null) ||
    (mode === "shared" && !isPublicId(value.variantId))) throw new Error("Invalid draft recovery metadata");
  return Object.freeze({
    operationId: value.operationId, fingerprint: value.fingerprint,
    expectedVersion: value.expectedVersion as number | null,
    ...(mode === "shared" ? { variantId: value.variantId as string } : {}),
  });
}

export function canSettleDraftConflict(mode: DraftMode, status: unknown, code: unknown): boolean {
  // These owner outcomes follow the exact original receipt lookup, and
  // therefore prove no committed effect for that operation.
  return status === 409 && (mode === "edit" ? code === "CATALOG_DRAFT_VERSION_CONFLICT" :
    mode === "shared" && (code === "SHARED_VARIANT_UNAVAILABLE" || code === "SHARED_OFFER_EXISTS"));
}
